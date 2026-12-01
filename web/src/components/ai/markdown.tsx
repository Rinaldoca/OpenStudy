import { memo, useContext, useEffect, useRef, useState } from "react";
import { Check, Code2, Copy, Shapes } from "lucide-react";
import type { ExtraProps } from "react-markdown";

type Element = NonNullable<ExtraProps["node"]>;
import { useTranslation } from "react-i18next";
import { copyText } from "@/lib/clipboard";
import { OpenFigureContext } from "@/lib/figure-viewer";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import "katex/dist/katex.min.css";

/* AI answers: Markdown (bold, lists, tables, code) with LaTeX math via KaTeX,
 * ```mermaid blocks drawn as diagrams (graphs, automata, trees) and ```svg
 * blocks shown as pictures (function plots). Styles: `.ai-md` in index.css.
 * Raw HTML in answers is not rendered; an SVG is shown through <img>, so any
 * script in it can't run. */

// Models also write \( … \) and \[ … \]; remark-math only knows $ … $ and $$ … $$.
// Convert outside code spans/blocks so code samples stay untouched.
export function normalizeMath(text: string): string {
  return text
    .split(/(```[\s\S]*?```|`[^`\n]*`)/g)
    .map((part, i) =>
      i % 2 === 1
        ? part
        : part
            .replace(/\\\[([\s\S]+?)\\\]/g, (_, m: string) => `\n$$\n${m.trim()}\n$$\n`)
            .replace(/\\\(([\s\S]+?)\\\)/g, (_, m: string) => `$${m.trim()}$`)
            // A formula alone on its line as $$ … $$ is meant as a centred display
            // formula, but remark-math only reads $$ as display on lines of their own.
            .replace(/^[ \t]*\$\$([^\n$][^\n]*?)\$\$[ \t]*$/gm, (_, m: string) => `$$\n${m.trim()}\n$$`)
    )
    .join("");
}

/** A code block with a copy button in its corner. */
function CodeBlock({ children }: { children?: React.ReactNode }) {
  const { t } = useTranslation();
  const ref = useRef<HTMLPreElement>(null);
  const [done, setDone] = useState(false);
  return (
    <div className="ai-code">
      <pre ref={ref}>{children}</pre>
      <button
        type="button"
        aria-label={t("ai.copyCode")}
        title={t("ai.copyCode")}
        onClick={async () => {
          if (await copyText(ref.current?.innerText.replace(/\n$/, "") ?? "")) {
            setDone(true);
            setTimeout(() => setDone(false), 1500);
          }
        }}
        className="ai-code-copy"
      >
        {done ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
      </button>
    </div>
  );
}

let mermaidReady: Promise<typeof import("mermaid").default> | null = null;
function loadMermaid() {
  // Own chunk, only downloaded when an answer has a diagram.
  mermaidReady ??= import("mermaid").then(({ default: m }) => m);
  return mermaidReady;
}

/** A theme colour token as [r, g, b] (themes define them in oklch, which mermaid
 *  can't read, so let the browser resolve it on a 1-pixel canvas). */
function tokenRgb(name: string): [number, number, number] {
  const c = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
  if (!c) return [0, 0, 0];
  c.fillStyle = getComputedStyle(document.documentElement).getPropertyValue(name).trim() || "#000";
  c.fillRect(0, 0, 1, 1);
  const [r, g, b] = c.getImageData(0, 0, 1, 1).data;
  return [r, g, b];
}
const hex = ([r, g, b]: [number, number, number]) => "#" + [r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("");

function mermaidTheme() {
  const [r, g, b] = tokenRgb("--bg");
  const dark = 0.299 * r + 0.587 * g + 0.114 * b < 128;
  const card = hex(tokenRgb("--surface-2")); // the figure card behind the diagram
  return {
    theme: dark ? ("dark" as const) : ("neutral" as const),
    themeVariables: { background: card, edgeLabelBackground: card, fontFamily: "inherit" },
  };
}

const SVG_START = /^\s*(<\?xml[^>]*>\s*)?<svg[\s>]/i;

// Rendered diagrams, by theme + source. Answers re-render whenever the chat is
// polled; with the cache a diagram never goes back to the loading placeholder.
const drawn = new Map<string, string>();

/** A drawing (mermaid diagram or SVG): click to enlarge, with a switch to its source. */
function Figure({ kind, code }: { kind: "mermaid" | "svg"; code: string }) {
  const { t } = useTranslation();
  const openFigure = useContext(OpenFigureContext);
  const [theme] = useState(() => (kind === "mermaid" ? mermaidTheme() : null));
  const key = theme ? `${theme.theme}|${theme.themeVariables.background}|${code}` : "";
  const [svg, setSvg] = useState<string | null>(() => drawn.get(key) ?? null);
  const [failed, setFailed] = useState(false);
  const [source, setSource] = useState(false);

  useEffect(() => {
    if (!theme || drawn.has(key)) return;
    let cancelled = false;
    (async () => {
      const mermaid = await loadMermaid();
      // Drawn in the app's own colours (light or dark), not a white sheet.
      mermaid.initialize({ startOnLoad: false, securityLevel: "strict", ...theme, fontFamily: "inherit" });
      if (!(await mermaid.parse(code, { suppressErrors: true }))) throw new Error("invalid diagram");
      const out = await mermaid.render(`mmd-${Math.random().toString(36).slice(2)}`, code);
      drawn.set(key, out.svg);
      if (!cancelled) setSvg(out.svg);
    })().catch(() => !cancelled && setFailed(true));
    return () => {
      cancelled = true;
    };
  }, [theme, key, code]);

  if (failed || (kind === "svg" && !SVG_START.test(code))) {
    return (
      <>
        {failed && <p className="text-xs text-muted">{t("ai.diagramFailed")}</p>}
        <CodeBlock>
          <code>{code}</code>
        </CodeBlock>
      </>
    );
  }
  const svgSrc = kind === "svg" ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(code.trim())}` : "";
  const open = () => openFigure?.(kind === "svg" ? { src: svgSrc } : { svg: svg ?? "" });
  return (
    <div className="ai-figure">
      <button type="button" data-noprint className="ai-figure-toggle" onClick={() => setSource((v) => !v)}>
        {source ? <Shapes className="h-3.5 w-3.5" /> : <Code2 className="h-3.5 w-3.5" />}
        {source ? t("ai.showDiagram") : t("ai.showSource")}
      </button>
      {source ? (
        <CodeBlock>
          <code>{code}</code>
        </CodeBlock>
      ) : kind === "svg" ? (
        <button type="button" onClick={open} title={t("ai.enlarge")} className="ai-figure-open">
          <img className="ai-figure-body" alt="" src={svgSrc} />
        </button>
      ) : svg ? (
        <button type="button" onClick={open} title={t("ai.enlarge")} className="ai-figure-open">
          {/* mermaid sanitizes its own output (securityLevel "strict"). */}
          <div className="ai-figure-body ai-figure-themed" dangerouslySetInnerHTML={{ __html: svg }} />
        </button>
      ) : (
        <div className="ai-figure-body ai-figure-themed h-24 animate-pulse" />
      )}
    </div>
  );
}

/** A picture in an answer (Markdown image): click to enlarge. */
function AnswerImage({ src, alt }: { src?: string; alt?: string }) {
  const { t } = useTranslation();
  const openFigure = useContext(OpenFigureContext);
  if (!src) return null;
  return (
    <button type="button" onClick={() => openFigure?.({ src })} title={t("ai.enlarge")} className="ai-figure-open">
      <img src={src} alt={alt ?? ""} className="max-w-full rounded-lg border border-border/60" />
    </button>
  );
}

/** The language and text of a fenced code block, from its <pre><code class="language-x">. */
function fence(node: Element | undefined): { lang: string; code: string } | null {
  const code = node?.children.find((c): c is Element => c.type === "element" && c.tagName === "code");
  if (!code) return null;
  const cls = ([] as unknown[]).concat(code.properties?.className ?? []).map(String);
  const lang = cls.find((c) => c.startsWith("language-"))?.slice(9).toLowerCase() ?? "";
  const text = code.children.map((c) => (c.type === "text" ? c.value : "")).join("");
  return { lang, code: text };
}

// Defined once: components created inside render are new types every render,
// so React would throw away and rebuild every diagram on each poll (the flicker).
const REMARK = [remarkGfm, remarkMath];
const REHYPE: Parameters<typeof ReactMarkdown>[0]["rehypePlugins"] = [
  [rehypeKatex, { throwOnError: false, strict: "ignore" }],
];
const COMPONENTS: Parameters<typeof ReactMarkdown>[0]["components"] = {
  a: ({ node: _node, ...props }) => <a {...props} target="_blank" rel="noopener noreferrer" />,
  img: ({ src, alt }) => <AnswerImage src={typeof src === "string" ? src : undefined} alt={alt} />,
  pre: ({ node, children }) => {
    const f = fence(node);
    if (f && (f.lang === "mermaid" || f.lang === "svg")) return <Figure kind={f.lang} code={f.code} />;
    return <CodeBlock>{children}</CodeBlock>;
  },
};

export const Markdown = memo(function Markdown({ text }: { text: string }) {
  return (
    <div className="ai-md">
      <ReactMarkdown remarkPlugins={REMARK} rehypePlugins={REHYPE} components={COMPONENTS}>
        {normalizeMath(text)}
      </ReactMarkdown>
    </div>
  );
});
