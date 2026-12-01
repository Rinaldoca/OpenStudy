import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "./api";

/* Shared state + hooks for the Ask AI panel (components/ai/ask-ai.tsx). */

export type ProviderId = "claude" | "gemini" | "chatgpt";
export const PROVIDER_LABELS: Record<ProviderId, string> = {
  claude: "Claude",
  gemini: "Gemini",
  chatgpt: "ChatGPT",
};
type ProvidersResponse = {
  ai_enabled?: boolean;
  local_mode: boolean;
  providers: { id: ProviderId; installed: boolean; hint: string }[];
};
export type AskContext = {
  selection?: string;
  path?: string;
  page?: number;
  /** A crop of the selected area of a PDF page: the AI can look at the formula itself. */
  image?: HTMLCanvasElement;
};
export type Turn = { question: string; answer: string };

const STORAGE_KEY = "openstudy.aiProvider";
export const ASK_EVENT = "openstudy:ask";

// ponytail: module-level "which file/page is open" — one viewer at a time; a context if that changes.
let openFile: string | null = null;
let openPage: number | null = null;
export function setOpenFile(path: string | null) {
  openFile = path;
}
export function getOpenFile() {
  return openFile;
}
export function setOpenPage(page: number | null) {
  openPage = page;
}

// Symbol-font PDFs (Word's Symbol / MT Extra) put math in the private-use area
// (U+F0xx = the font's byte). Map the usual ones back to real characters.
const SYMBOL_FONT: Record<number, string> = {
  0x2b: "+", 0x2d: "−", 0x3d: "=", 0x3c: "<", 0x3e: ">", 0xa3: "≤", 0xb3: "≥", 0xb1: "±", 0xb4: "×", 0xb8: "÷",
  0xb9: "≠", 0xbb: "≈", 0xa5: "∞", 0xd6: "√", 0xe5: "∑", 0xd5: "∏", 0xf2: "∫", 0xb6: "∂", 0xd1: "∇", 0xa2: "′",
  0xae: "→", 0xac: "←", 0xde: "⇒", 0xdb: "⇔", 0xce: "∈", 0xcf: "∉", 0xcc: "⊄", 0xcd: "⊂", 0xc7: "∩", 0xc8: "∪",
  0xc6: "∅", 0xd9: "∧", 0xda: "∨", 0xd8: "¬", 0x22: "∀", 0x24: "∃", 0x40: "≅", 0xb7: "•", 0xb0: "°",
};
const LIGATURES: Record<string, string> = { fb00: "ff", fb01: "fi", fb02: "fl", fb03: "ffi", fb04: "ffl" };
const chr = (hex: number) => String.fromCharCode(hex);
const PRIVATE_USE = new RegExp("[" + chr(0xf000) + "-" + chr(0xf0ff) + "]", "g");
const LIGATURE = new RegExp("[" + chr(0xfb00) + "-" + chr(0xfb04) + "]", "g");
const INVISIBLE = new RegExp("[" + [0xad, 0x200b, 0x200c, 0x200d, 0x2060, 0xfeff].map(chr).join("") + "]", "g");

/** Selected text as the AI should read it: PDF symbol-font characters and
 *  ligatures turned back into what they stand for, invisible characters removed.
 *  Minus signs, ± ≤ ≥ and super/subscripts are left exactly as they are. */
export function cleanSelection(text: string): string {
  return text
    .replace(PRIVATE_USE, (c) => {
      const b = c.charCodeAt(0) - 0xf000;
      return SYMBOL_FONT[b] ?? (b >= 0x20 && b < 0x7f ? chr(b) : c);
    })
    .replace(LIGATURE, (c) => LIGATURES[c.charCodeAt(0).toString(16)])
    .replace(INVISIBLE, "");
}

/** The selected text. Math rendered by KaTeX (in AI answers) is a hidden MathML
 *  copy plus styled spans, which a plain toString() reads twice and garbled:
 *  those formulas are replaced by their LaTeX source instead. */
function selectedText(sel: Selection): string {
  const plain = sel.toString();
  if (!sel.rangeCount) return plain;
  const frag = sel.getRangeAt(0).cloneContents();
  const maths = frag.querySelectorAll(".katex");
  if (!maths.length) return plain;
  maths.forEach((k) => {
    const tex = k.querySelector('annotation[encoding="application/x-tex"]')?.textContent;
    k.replaceWith(document.createTextNode(tex ? "$" + tex + "$" : (k.textContent ?? "")));
  });
  const box = document.createElement("div");
  box.style.cssText = "position:fixed;left:-9999px;top:0;white-space:pre-wrap";
  box.append(frag);
  document.body.append(box);
  const text = box.innerText || box.textContent || plain;
  box.remove();
  return text;
}

/** A crop of the page canvas around the selection (the page's own rendering, so
 *  every sign, subscript and fraction bar is there). Null outside a PDF page. */
function snapshotSelection(range: Range, page: HTMLElement | undefined): HTMLCanvasElement | null {
  const canvas = page?.querySelector<HTMLCanvasElement>("[data-pdf-canvas] canvas");
  if (!page || !canvas || !canvas.width) return null;
  const pr = page.getBoundingClientRect();
  const rr = range.getBoundingClientRect();
  const pad = 8;
  const x0 = Math.max(pr.left, rr.left - pad);
  const y0 = Math.max(pr.top, rr.top - pad);
  const x1 = Math.min(pr.right, rr.right + pad);
  const y1 = Math.min(pr.bottom, rr.bottom + pad);
  if (x1 - x0 < 4 || y1 - y0 < 4 || pr.width < 1) return null;
  const k = canvas.width / pr.width;
  const out = document.createElement("canvas");
  out.width = Math.round((x1 - x0) * k);
  out.height = Math.round((y1 - y0) * k);
  const c = out.getContext("2d");
  if (!c) return null;
  c.fillStyle = "#fff";
  c.fillRect(0, 0, out.width, out.height);
  c.drawImage(canvas, (x0 - pr.left) * k, (y0 - pr.top) * k, (x1 - x0) * k, (y1 - y0) * k, 0, 0, out.width, out.height);
  return out;
}

/** What the user is looking at right now: open file, PDF page, selected text.
 *  A selection inside a PDF reports its own page (`data-pdf-page`) and a picture of it. */
export function currentContext(): AskContext {
  const sel = window.getSelection();
  const selection = (sel && cleanSelection(selectedText(sel)).trim()) || undefined;
  const node = sel && sel.rangeCount ? sel.getRangeAt(0).startContainer : null;
  const el = node instanceof Element ? node : node?.parentElement;
  const pageEl = el?.closest<HTMLElement>("[data-pdf-page]") ?? undefined;
  const page = Number(pageEl?.dataset.pdfPage) || openPage || undefined;
  const image = selection && sel && pageEl ? (snapshotSelection(sel.getRangeAt(0), pageEl) ?? undefined) : undefined;
  return { selection, path: openFile ?? undefined, page: openFile ? page : undefined, image };
}

// Jump to a PDF page from the Ask panel. The viewer may still be loading the
// file, so the target waits here until that PDF's view picks it up.
export const GOTO_PAGE_EVENT = "openstudy:goto-page";
let pendingPage: { path: string; page: number } | null = null;
export function gotoPage(path: string, page: number) {
  pendingPage = { path, page };
  window.dispatchEvent(new CustomEvent(GOTO_PAGE_EVENT));
}
/** The page to scroll `path` to, once; null if the request was for another file. */
export function takePendingPage(path: string): number | null {
  if (pendingPage?.path !== path) return null;
  const { page } = pendingPage;
  pendingPage = null;
  return page;
}

/** Open the Ask panel from anywhere (AI bubble, selection popup). */
export function askAi(ctx: AskContext) {
  window.dispatchEvent(new CustomEvent<AskContext>(ASK_EVENT, { detail: ctx }));
}

export function useAiProviders() {
  return useQuery({
    queryKey: ["ai", "providers"],
    queryFn: () => api.get<ProvidersResponse>("/api/ai/providers"),
    staleTime: 5 * 60_000,
  });
}

export function useDefaultProvider(): [ProviderId | null, (p: ProviderId) => void] {
  const [value, setValue] = useState<ProviderId | null>(() => {
    try {
      return localStorage.getItem(STORAGE_KEY) as ProviderId | null;
    } catch {
      return null;
    }
  });
  function set(p: ProviderId) {
    setValue(p);
    try {
      localStorage.setItem(STORAGE_KEY, p);
    } catch {
      /* private mode: keep it for this session only */
    }
  }
  return [value, set];
}
