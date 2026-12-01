import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowDown,
  Check,
  Copy,
  Download,
  FileText,
  FolderOpen,
  ImagePlus,
  Loader2,
  Maximize2,
  Minus,
  Minimize2,
  MoreHorizontal,
  PanelLeft,
  Pencil,
  Plus,
  Printer,
  RefreshCw,
  Search,
  Send,
  Sparkles,
  Square,
  SquarePen,
  Trash2,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { useTranslation } from "react-i18next";
import {
  ASK_EVENT,
  PROVIDER_LABELS,
  askAi,
  currentContext,
  getOpenFile,
  gotoPage,
  useAiProviders,
  useDefaultProvider,
  type AskContext,
  type ProviderId,
} from "@/lib/ai";
import {
  chatToMarkdown,
  fmtTokens,
  groupChats,
  prepareImage,
  useChat,
  useChats,
  useDeleteChat,
  useModels,
  useRenameChat,
  useSendMessage,
  useStored,
  type ChatMessage,
  type PastedImage,
} from "@/lib/ai-chats";
import { API_BASE } from "@/lib/api";
import { useOpenFiles } from "@/lib/open-files";
import { fmtDateShort } from "@/lib/time";
import { cn } from "@/lib/cn";
import { copyText } from "@/lib/clipboard";
import { OpenFigureContext, type FigureView } from "@/lib/figure-viewer";
import { Markdown } from "./markdown";

/* Ask AI (Claude / Gemini via the AI CLIs of the computer hosting OpenStudy)
 * about selected text, the open file or pasted images. Chats are saved and
 * shared with everyone who has AI access. Backend: app/routers/ai.py,
 * app/routers/ai_chats.py. */

/** Settings → AI assistant. */
export function AiSettingsCard() {
  const { t } = useTranslation();
  const { data, isPending } = useAiProviders();
  const [provider, setProvider] = useDefaultProvider();
  if (isPending) return <Loader2 className="h-4 w-4 animate-spin text-muted" />;
  if (!(data?.ai_enabled ?? data?.local_mode)) return <p className="text-sm text-muted">{t("ai.needsLocalMode")}</p>;
  const active = provider ?? data.providers.find((p) => p.installed)?.id;
  return (
    <div className="flex flex-col gap-2">
      <p className="text-sm text-muted mb-1">{t("ai.settingsBody")}</p>
      {data.providers.map((p) => (
        <button
          key={p.id}
          type="button"
          disabled={!p.installed}
          onClick={() => setProvider(p.id)}
          className={cn(
            "flex items-center gap-3 rounded-md border px-3 py-2 text-left transition-colors",
            active === p.id ? "border-fg/60 bg-surface-2" : "border-border/60 hover:bg-surface-2/60",
            !p.installed && "opacity-70 cursor-default hover:bg-transparent"
          )}
        >
          <span className="h-4 w-4 shrink-0 flex items-center justify-center">
            {active === p.id && p.installed && <Check className="h-4 w-4" />}
          </span>
          <span className="min-w-0">
            <span className="block text-sm font-medium">{PROVIDER_LABELS[p.id]}</span>
            <span className="block text-xs text-muted">
              {p.installed ? t("ai.installed") : t("ai.notInstalled", { hint: p.hint })}
            </span>
          </span>
        </button>
      ))}
    </div>
  );
}

const MIN_W = 340;
const DEFAULT_W = 520;
const maxWidth = () => Math.min(1200, Math.round(window.innerWidth * 0.95));
const clampWidth = (w: number) => Math.max(MIN_W, Math.min(maxWidth(), w));

const FS_MIN = 0.8;
const FS_MAX = 1.8;
const clampFs = (v: number) => Math.max(FS_MIN, Math.min(FS_MAX, Math.round(v * 10) / 10));

const iconBtn =
  "inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-md text-muted hover:text-fg hover:bg-surface-2 disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-muted";
const isAbort = (err: unknown) => (err as Error | undefined)?.name === "AbortError";
const escHtml = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

/** The search box's text, once you stop typing. */
function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const id = setTimeout(() => setV(value), ms);
    return () => clearTimeout(id);
  }, [value, ms]);
  return v;
}

/** Selection popup + Ask panel. Mounted once in the app shell. */
export function AskAi() {
  const { t } = useTranslation();
  const providers = useAiProviders();
  const [savedProvider, setSavedProvider] = useDefaultProvider();
  const installed = (providers.data?.providers ?? []).filter((p) => p.installed);
  const enabled = Boolean((providers.data?.ai_enabled ?? providers.data?.local_mode) && installed.length);
  const provider = installed.some((p) => p.id === savedProvider) ? savedProvider! : installed[0]?.id;
  const { open: openFile } = useOpenFiles();

  const [open, setOpen] = useState(false);
  const [maximized, setMaximized] = useState(false);
  const [activeId, setActiveId] = useStored<string | null>("openstudy.aiChat", null);
  const [ctx, setCtx] = useState<AskContext>({});
  const [page, setPage] = useState("");
  const [question, setQuestion] = useState("");
  const [images, setImages] = useState<PastedImage[]>([]);
  const [width, setWidth] = useStored("openstudy.aiWidth", DEFAULT_W);
  const [liveWidth, setLiveWidth] = useState<number | null>(null);
  const [fontScale, setFontScale] = useStored("openstudy.aiFontScale", 1);
  const [sidebar, setSidebar] = useStored("openstudy.aiSidebar", true);
  const [chosenModels, setChosenModels] = useStored<Record<string, string>>("openstudy.aiModels", {});
  const [courseFiles, setCourseFiles] = useStored("openstudy.aiCourseFiles", true);
  const [popup, setPopup] = useState<{ x: number; y: number; ctx: AskContext } | null>(null);
  const [search, setSearch] = useState("");
  const [renaming, setRenaming] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [lightbox, setLightboxRaw] = useState<FigureView | null>(null);
  const [lightboxFull, setLightboxFull] = useState(false);
  const [menu, setMenu] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  const [stopped, setStopped] = useState(false);
  const [atBottom, setAtBottom] = useState(true);
  const panelRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const logRef = useRef<HTMLDivElement>(null);
  const aborter = useRef<AbortController | null>(null);
  // Read by long-lived listeners (keyboard shortcut, askAi events).
  const openRef = useRef(open);
  const providerRef = useRef(provider);
  useEffect(() => {
    openRef.current = open;
    providerRef.current = provider;
  });

  const searchTerm = useDebounced(search, 250);
  const chats = useChats(open && enabled, searchTerm);
  const send = useSendMessage((id) => setActiveId(id));
  const chat = useChat(open ? activeId : null, send.isPending);
  const models = useModels(open && enabled);
  const renameChat = useRenameChat();
  const deleteChat = useDeleteChat();

  const messages = chat.data?.messages ?? [];
  const modelOptions = (provider && models.data?.[provider]) || [];
  const model =
    provider && modelOptions.some((m) => m.id === chosenModels[provider]) ? chosenModels[provider] : "";

  // The open chat was deleted (by you or the other person): back to a new one.
  useEffect(() => {
    if (activeId && chat.error) setActiveId(null);
  }, [activeId, chat.error, setActiveId]);

  // Open from askAi(): a selection or file starts a new chat about it.
  const resetSend = send.reset;
  useEffect(() => {
    const h = (e: Event) => {
      const detail = (e as CustomEvent<AskContext>).detail;
      if (detail.selection || detail.path) {
        const { image, ...rest } = detail;
        setCtx(rest);
        setActiveId(null);
        setPage(detail.page ? String(detail.page) : "");
        setStopped(false);
        resetSend();
        // A picture of the selected area, so the AI sees the formula itself (Claude only).
        setImages((cur) => cur.filter((i) => !i.snap));
        if (image && providerRef.current === "claude") {
          image.toBlob(async (blob) => {
            if (!blob) return;
            try {
              const img = await prepareImage(blob);
              setImages((cur) => [...cur.filter((i) => !i.snap), { ...img, snap: true }].slice(0, 6));
            } catch {
              /* the text alone still goes */
            }
          }, "image/png");
        }
      }
      setOpen(true);
      setPopup(null);
      setTimeout(() => inputRef.current?.focus(), 0);
    };
    window.addEventListener(ASK_EVENT, h);
    return () => window.removeEventListener(ASK_EVENT, h);
  }, [resetSend, setActiveId]);

  // Ctrl/Cmd+J or +K opens or closes the panel from anywhere.
  useEffect(() => {
    if (!enabled) return;
    const h = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey) return;
      const k = e.key.toLowerCase();
      if (k !== "j" && k !== "k") return;
      e.preventDefault();
      if (openRef.current) setOpen(false);
      else askAi(currentContext());
    };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [enabled]);

  // While open (tablet/desktop), publish the panel's width as --ai-panel-w so
  // the page and the file viewer make room instead of being covered; a PDF
  // refits to its narrower pane, live while the edge is dragged. Maximized, the
  // panel covers everything, so nothing makes room.
  const shown = open && enabled && Boolean(provider);
  const pushWidth = clampWidth(liveWidth ?? width);
  useEffect(() => {
    const root = document.documentElement;
    const apply = () =>
      root.style.setProperty(
        "--ai-panel-w",
        shown && !maximized && window.innerWidth >= 640 ? `${clampWidth(pushWidth)}px` : "0px"
      );
    apply();
    window.addEventListener("resize", apply);
    return () => {
      window.removeEventListener("resize", apply);
      root.style.setProperty("--ai-panel-w", "0px");
    };
  }, [shown, pushWidth, maximized]);

  // Keep the newest message in view.
  useEffect(() => {
    endRef.current?.scrollIntoView({ block: "end" });
  }, [messages.length, send.isPending, activeId, open]);

  // The question box grows with what you type.
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight + 2, 224)}px`;
  }, [question, shown, maximized, fontScale]);

  // Pinch and Ctrl +/- are left to the browser (your own page zoom); the
  // panel's text size is only changed from its "more" menu.

  // Esc closes the enlarged picture wherever focus is.
  useEffect(() => {
    if (!lightbox) return;
    const h = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      setLightboxRaw(null);
    };
    window.addEventListener("keydown", h, true);
    return () => window.removeEventListener("keydown", h, true);
  }, [lightbox]);

  // Floating "Ask AI" button next to selected text.
  useEffect(() => {
    if (!enabled) return;
    function onUp(e: MouseEvent | KeyboardEvent) {
      if (panelRef.current?.contains(e.target as Node)) return;
      const sel = window.getSelection();
      const text = sel?.toString().trim() ?? "";
      const inField = (e.target as HTMLElement)?.closest?.("input, textarea, [contenteditable]");
      if (!sel || sel.rangeCount === 0 || text.length < 3 || inField) {
        setPopup(null);
        return;
      }
      const r = sel.getRangeAt(0).getBoundingClientRect();
      // Capture context now (incl. the PDF page the selection is on); clicking may clear it.
      setPopup({ x: Math.min(r.left + r.width / 2, window.innerWidth - 60), y: r.bottom + 8, ctx: currentContext() });
    }
    function onDown(e: MouseEvent) {
      if (!(e.target as HTMLElement)?.closest?.("[data-ask-popup]")) setPopup(null);
    }
    document.addEventListener("mouseup", onUp);
    document.addEventListener("keyup", onUp);
    document.addEventListener("mousedown", onDown);
    return () => {
      document.removeEventListener("mouseup", onUp);
      document.removeEventListener("keyup", onUp);
      document.removeEventListener("mousedown", onDown);
    };
  }, [enabled]);

  if (!enabled || !provider) return null;
  const currentProvider: ProviderId = provider;

  async function addImages(files: Blob[]) {
    let count = images.length;
    for (const f of files) {
      if (count >= 6) {
        toast.error(t("ai.tooManyImages"));
        return;
      }
      try {
        const img = await prepareImage(f);
        count += 1;
        setImages((cur) => [...cur, img]);
      } catch (err) {
        toast.error(t("ai.imageFailed", { msg: (err as Error).message }));
      }
    }
  }

  function onPaste(e: React.ClipboardEvent) {
    const files = Array.from(e.clipboardData.items)
      .filter((it) => it.kind === "file" && it.type.startsWith("image/"))
      .map((it) => it.getAsFile())
      .filter((f): f is File => Boolean(f));
    if (files.length) {
      e.preventDefault();
      void addImages(files);
    }
  }

  /** Send one question. `fromBox`: it came from the question box (so clear the box on success, restore on failure). */
  function submit(q: string, c: AskContext, pg: string, imgs: PastedImage[], fromBox: boolean) {
    const pdf = c.path?.toLowerCase().endsWith(".pdf");
    const ac = new AbortController();
    aborter.current = ac;
    setStopped(false);
    send.mutate(
      {
        chatId: activeId,
        provider: currentProvider,
        model,
        question: q,
        selection: c.selection,
        path: c.path,
        page: pdf && Number(pg) > 0 ? Number(pg) : undefined,
        images: imgs,
        course: courseFiles && canReadFolder ? courseFor(c) : "",
        signal: ac.signal,
      },
      {
        onSuccess: () => {
          if (fromBox) {
            setCtx({});
            setImages([]);
          }
        },
        onError: (err) => {
          if (fromBox && !isAbort(err)) setQuestion(q);
        },
      }
    );
    if (fromBox) setQuestion("");
  }

  function sendNow() {
    askNow(question.trim());
  }

  function askNow(q: string) {
    if (!q || send.isPending || imagesBlocked) return;
    submit(q, ctx, page, images, true);
  }

  /** Stop waiting for the answer. The AI still finishes on the server; its answer appears in the chat when it's done. */
  function stop() {
    aborter.current?.abort();
    setStopped(true);
    toast.info(t("ai.stopped"));
  }

  /** Ask the same question again, with the provider and model chosen now. */
  async function regenerate(q: ChatMessage) {
    if (send.isPending) return;
    let imgs: PastedImage[] = [];
    if (q.images.length) {
      if (!canSeeImages) {
        toast.error(t("ai.imagesNeedClaude"));
        return;
      }
      try {
        imgs = await Promise.all(
          q.images.map(async (id) => {
            const r = await fetch(`${API_BASE}/api/ai/images/${id}`, { credentials: "include" });
            if (!r.ok) throw new Error(String(r.status));
            return prepareImage(await r.blob());
          })
        );
      } catch (err) {
        toast.error(t("ai.imageFailed", { msg: (err as Error).message }));
        return;
      }
    }
    const c = q.context ?? {};
    submit(q.content, c, c.page ? String(c.page) : "", imgs, false);
  }

  /** Put an earlier question back in the box to change it and send it again. */
  function editQuestion(q: ChatMessage) {
    setQuestion(q.content);
    setCtx(q.context ?? {});
    setPage(q.context?.page ? String(q.context.page) : "");
    setTimeout(() => {
      inputRef.current?.focus();
      inputRef.current?.setSelectionRange(q.content.length, q.content.length);
    }, 0);
  }

  async function copy(key: string, text: string) {
    if (await copyText(text)) {
      setCopied(key);
      setTimeout(() => setCopied((cur) => (cur === key ? null : cur)), 1500);
    }
  }

  /** Show page `n` of a file in the viewer (opening it if needed). */
  function showPage(path: string, n?: number) {
    if (getOpenFile() !== path) openFile(path);
    if (n) gotoPage(path, n);
    if (window.innerWidth < 640 || maximized) setOpen(false); // the panel would cover it
  }

  function newChat() {
    setActiveId(null);
    setCtx({});
    setImages([]);
    setStopped(false);
    send.reset();
    if (window.innerWidth < 640) setSidebar(false);
    setTimeout(() => inputRef.current?.focus(), 0);
  }

  function startResize(e: React.PointerEvent) {
    e.preventDefault();
    const move = (ev: PointerEvent) => setLiveWidth(clampWidth(window.innerWidth - ev.clientX));
    const up = (ev: PointerEvent) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      setWidth(clampWidth(window.innerWidth - ev.clientX));
      setLiveWidth(null);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  }

  function setLightbox(f: FigureView | null) {
    setLightboxFull(false);
    setLightboxRaw(f);
  }
  const openImage = (src: string) => setLightbox({ src });

  const zoomBy = (d: number) => setFontScale(clampFs(fontScale + d));

  function onPanelKey(e: React.KeyboardEvent) {
    if (e.key === "Escape" && (e.target as HTMLElement).tagName !== "SELECT") {
      e.nativeEvent.stopPropagation(); // don't also close the file viewer underneath
      if (lightbox) setLightbox(null);
      else if (menu) setMenu(false);
      else if (maximized) setMaximized(false);
      else setOpen(false);
    }
  }

  const chatTitle = (activeId && chat.data?.title) || t("ai.newChat");

  function downloadMarkdown() {
    setMenu(false);
    const md = chatToMarkdown(chatTitle, messages, { you: t("ai.you"), ai: "AI" });
    const url = URL.createObjectURL(new Blob([md], { type: "text/markdown;charset=utf-8" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `${chatTitle.replace(/[\\/:*?"<>|\n\r]+/g, " ").trim().slice(0, 80) || "chat"}.md`;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  /** The chat in a clean window, ready for the browser's print dialog (Save as PDF). */
  function printChat() {
    setMenu(false);
    const log = logRef.current;
    if (!log) return;
    const w = window.open("", "_blank");
    if (!w) {
      toast.error(t("ai.popupBlocked"));
      return;
    }
    const css = Array.from(document.querySelectorAll('link[rel="stylesheet"], style')).map((n) => n.outerHTML).join("\n");
    w.document.write(
      `<!doctype html><html><head><meta charset="utf-8"><base href="${location.origin}/"><title>${escHtml(chatTitle)}</title>${css}` +
        `<style>html,body{background:#fff!important;color:#111!important}body{max-width:800px;margin:0 auto;padding:24px}` +
        `[data-noprint]{display:none!important}.flex-col{display:flex;flex-direction:column;gap:20px}</style></head>` +
        `<body><h1 style="font-size:20px;font-weight:700;margin:0 0 16px">${escHtml(chatTitle)}</h1>${log.innerHTML}</body></html>`
    );
    w.document.close();
    setTimeout(() => {
      w.focus();
      w.print();
    }, 800);
  }

  // The course the AI may read: of the file this question is about, the open
  // file, the folder you're in (?dir=), or the chat's last question.
  const firstSegment = (p?: string | null) => (p && p.includes("/") ? p.split("/")[0] : "");
  function courseFor(c: AskContext) {
    return (
      firstSegment(c.path) ||
      firstSegment(getOpenFile()) ||
      (new URLSearchParams(window.location.search).get("dir") ?? "").split("/")[0] ||
      firstSegment([...messages].reverse().find((m) => m.context?.path)?.context?.path)
    );
  }
  const course = courseFor(ctx);
  const canReadFolder = currentProvider === "claude";
  const canSeeImages = currentProvider === "claude";
  const imagesBlocked = images.length > 0 && !canSeeImages;

  const panelWidth = clampWidth(liveWidth ?? width);
  const wide = (maximized ? window.innerWidth : panelWidth) >= 640;
  const isPdf = ctx.path?.toLowerCase().endsWith(".pdf");
  const sending = send.isPending ? send.variables : undefined;
  const last = messages[messages.length - 1];
  // Polling may already show our question before the answer arrives.
  const showOptimistic = sending && !(last?.role === "user" && last.content === sending.question);
  const othersPending = chat.data?.pending && !send.isPending;
  const chatTokens = messages.reduce((sum, m) => sum + (m.usage ? m.usage.input + m.usage.output : 0), 0);
  const sendError = send.error && !isAbort(send.error) ? (send.error as Error).message : null;
  const groups = groupChats(chats.data ?? []);
  const groupLabel = { today: t("ai.groupToday"), week: t("ai.groupWeek"), older: t("ai.groupOlder") };
  const column = maximized ? "mx-auto w-full max-w-3xl" : "";
  const pct = Math.round(fontScale * 100);

  return (
    <>
      {popup && (
        <button
          type="button"
          data-ask-popup
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => askAi(popup.ctx)}
          style={{ left: popup.x, top: popup.y }}
          className="fixed z-[70] -translate-x-1/2 inline-flex items-center gap-1.5 rounded-full border border-border/60 bg-surface px-3 py-1.5 text-xs font-medium shadow-lg hover:bg-surface-2"
        >
          <Sparkles className="h-3.5 w-3.5" />
          {t("ai.ask")}
        </button>
      )}

      {!open && (
        <button
          type="button"
          aria-label={t("ai.ask")}
          title={`${t("ai.ask")} (Ctrl+J)`}
          // Keep the text selection alive so it's sent along.
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => askAi(currentContext())}
          className="fixed z-[60] right-4 bottom-24 md:bottom-6 h-12 w-12 inline-flex items-center justify-center rounded-full bg-fg text-bg shadow-lg hover:scale-105 transition-transform"
        >
          <Sparkles className="h-5 w-5" />
        </button>
      )}

      {open && (
        <div
          ref={panelRef}
          role="dialog"
          aria-label={t("ai.ask")}
          style={{ "--ai-w": `${panelWidth}px`, "--ai-fs": fontScale } as React.CSSProperties}
          onKeyDown={onPanelKey}
          onDragOver={(e) => {
            if (e.dataTransfer.types.includes("Files")) e.preventDefault();
          }}
          onDrop={(e) => {
            const files = Array.from(e.dataTransfer.files).filter((f) => f.type.startsWith("image/"));
            if (files.length) {
              e.preventDefault();
              void addImages(files);
            }
          }}
          className={cn(
            "fixed z-[60] flex bg-surface text-fg border-border/60 shadow-2xl",
            maximized
              ? "inset-0 h-[100dvh] w-full"
              : "inset-x-0 bottom-0 h-[88dvh] border-t sm:inset-auto sm:right-0 sm:top-0 sm:h-[100dvh] sm:w-[var(--ai-w)] sm:border-t-0 sm:border-l"
          )}
        >
          {/* Drag the left edge to make the panel wider or narrower; double-click resets. */}
          {!maximized && (
            <div
              onPointerDown={startResize}
              onDoubleClick={() => setWidth(DEFAULT_W)}
              title={t("ai.resize")}
              className="hidden sm:block absolute left-0 top-0 h-full w-2 -translate-x-1/2 cursor-col-resize z-20 hover:bg-info/40 active:bg-info/60"
            />
          )}

          {sidebar && !wide && (
            // Over the chat on narrow panels: dim it, tap outside to close.
            <button
              type="button"
              aria-label={t("ai.toggleSidebar")}
              onClick={() => setSidebar(false)}
              className="absolute inset-0 z-[9] cursor-default bg-black/40 animate-in fade-in-0 duration-150"
            />
          )}
          {sidebar && (
            <aside
              className={cn(
                "flex flex-col border-r border-border/60 bg-bg",
                wide ? "w-60 shrink-0" : "absolute inset-y-0 left-0 z-10 w-64 max-w-[85%] shadow-2xl"
              )}
            >
              <div className="flex h-[52px] shrink-0 items-center gap-1 border-b border-border/60 pl-4 pr-2">
                <span className="flex-1 font-serif text-[16px] leading-tight">{t("ai.chats")}</span>
                <button
                  type="button"
                  onClick={newChat}
                  aria-label={t("ai.newChat")}
                  title={t("ai.newChat")}
                  className={iconBtn}
                >
                  <SquarePen className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  onClick={() => setSidebar(false)}
                  aria-label={t("ai.toggleSidebar")}
                  title={t("ai.toggleSidebar")}
                  className={iconBtn}
                >
                  <PanelLeft className="h-4 w-4" />
                </button>
              </div>
              <div className="relative mx-3 mt-3 mb-1">
                <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted" />
                <input
                  type="search"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder={t("ai.search")}
                  aria-label={t("ai.search")}
                  className="w-full rounded-md border border-border/60 bg-surface-2 py-1.5 pl-7 pr-2 text-sm"
                />
              </div>
              <div className="flex-1 min-h-0 overflow-y-auto px-2 pb-3">
                {chats.isPending && <Loader2 className="h-4 w-4 animate-spin text-muted m-3" />}
                {chats.data?.length === 0 && (
                  <p className="px-2 py-3 text-xs text-muted">{searchTerm.trim() ? t("ai.noResults") : t("ai.noChats")}</p>
                )}
                {groups.map((g) => (
                  <div key={g.key}>
                    <div className="px-2 pt-3 pb-1 text-[11px] font-medium uppercase tracking-wide text-muted">
                      {groupLabel[g.key]}
                    </div>
                    {g.items.map((c) => (
                      <div
                        key={c.id}
                        role="button"
                        tabIndex={0}
                        className={cn(
                          "group flex items-start gap-1 rounded-md px-2 py-2 cursor-pointer",
                          c.id === activeId ? "bg-surface-2" : "hover:bg-surface-2/60"
                        )}
                        onClick={() => {
                          if (renaming === c.id || confirmDelete === c.id) return;
                          setActiveId(c.id);
                          setCtx({});
                          setStopped(false);
                          send.reset();
                          if (!wide) setSidebar(false);
                        }}
                        onKeyDown={(e) => {
                          if (e.target === e.currentTarget && e.key === "Enter") (e.currentTarget as HTMLElement).click();
                        }}
                      >
                        <div className="min-w-0 flex-1">
                          {renaming === c.id ? (
                            <input
                              autoFocus
                              defaultValue={c.title}
                              maxLength={200}
                              aria-label={t("ai.rename")}
                              onClick={(e) => e.stopPropagation()}
                              onFocus={(e) => e.currentTarget.select()}
                              onKeyDown={(e) => {
                                e.stopPropagation();
                                if (e.key === "Enter") e.currentTarget.blur();
                                else if (e.key === "Escape") {
                                  e.currentTarget.dataset.cancel = "1";
                                  e.currentTarget.blur();
                                }
                              }}
                              onBlur={(e) => {
                                const title = e.currentTarget.value.trim();
                                if (!e.currentTarget.dataset.cancel && title && title !== c.title)
                                  renameChat.mutate({ id: c.id, title });
                                setRenaming(null);
                              }}
                              className="w-full rounded border border-border bg-surface px-1.5 py-0.5 text-sm"
                            />
                          ) : confirmDelete === c.id ? (
                            <div className="text-sm text-critical">{t("ai.deleteConfirmShort")}</div>
                          ) : (
                            <>
                              <div className="text-sm truncate">{c.title || t("ai.untitled")}</div>
                              <div className="text-[11px] text-muted truncate">
                                {[c.created_by_name, fmtDateShort(c.updated_at)].filter(Boolean).join(" · ")}
                              </div>
                            </>
                          )}
                        </div>
                        {confirmDelete === c.id ? (
                          <>
                            <button
                              type="button"
                              aria-label={t("ai.delete")}
                              title={t("ai.delete")}
                              onClick={(e) => {
                                e.stopPropagation();
                                deleteChat.mutate(c.id);
                                setConfirmDelete(null);
                                if (c.id === activeId) newChat();
                              }}
                              className="p-1 text-critical hover:opacity-80"
                            >
                              <Check className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              aria-label={t("ai.cancel")}
                              title={t("ai.cancel")}
                              onClick={(e) => {
                                e.stopPropagation();
                                setConfirmDelete(null);
                              }}
                              className="p-1 text-muted hover:text-fg"
                            >
                              <X className="h-3.5 w-3.5" />
                            </button>
                          </>
                        ) : (
                          renaming !== c.id && (
                            <>
                              <button
                                type="button"
                                aria-label={t("ai.rename")}
                                title={t("ai.rename")}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setRenaming(c.id);
                                }}
                                className="opacity-0 group-hover:opacity-100 focus:opacity-100 [@media(hover:none)]:opacity-100 p-1 text-muted hover:text-fg"
                              >
                                <Pencil className="h-3.5 w-3.5" />
                              </button>
                              <button
                                type="button"
                                aria-label={t("ai.delete")}
                                title={t("ai.delete")}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setConfirmDelete(c.id);
                                }}
                                className="opacity-0 group-hover:opacity-100 focus:opacity-100 [@media(hover:none)]:opacity-100 p-1 text-muted hover:text-critical"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            </>
                          )
                        )}
                      </div>
                    ))}
                  </div>
                ))}
              </div>
            </aside>
          )}

          <section className="relative flex-1 min-w-0 flex flex-col">
            <div className="flex h-[52px] shrink-0 items-center gap-0.5 border-b border-border/60 px-2">
              {!sidebar && (
                <button
                  type="button"
                  onClick={() => setSidebar(true)}
                  aria-label={t("ai.toggleSidebar")}
                  title={t("ai.chats")}
                  className={iconBtn}
                >
                  <PanelLeft className="h-4 w-4" />
                </button>
              )}
              <span className="ml-1.5 mr-2 flex-1 min-w-0 truncate font-serif text-[16px] leading-tight tracking-[-0.005em]">
                {chatTitle}
              </span>
              {chatTokens > 0 && (
                <span className="hidden md:inline text-[11px] text-muted tnum shrink-0 mr-1.5" title={t("ai.chatTokensHint")}>
                  {t("ai.chatTokens", { total: fmtTokens(chatTokens) })}
                </span>
              )}
              <button
                type="button"
                onClick={() => setMenu((v) => !v)}
                aria-label={t("ai.more")}
                aria-expanded={menu}
                title={t("ai.more")}
                className={cn(iconBtn, menu && "bg-surface-2 text-fg")}
              >
                <MoreHorizontal className="h-4 w-4" />
              </button>
              <button
                type="button"
                onClick={() => setMaximized((v) => !v)}
                aria-label={maximized ? t("ai.restore") : t("ai.maximize")}
                title={maximized ? t("ai.restore") : t("ai.maximize")}
                className={cn(iconBtn, "hidden sm:inline-flex")}
              >
                {maximized ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}
              </button>
              {!(sidebar && wide) && (
                <button type="button" onClick={newChat} aria-label={t("ai.newChat")} title={t("ai.newChat")} className={iconBtn}>
                  <SquarePen className="h-4 w-4" />
                </button>
              )}
              <button
                type="button"
                onClick={() => setOpen(false)}
                aria-label={t("ai.close")}
                title={`${t("ai.close")} (Esc)`}
                className={iconBtn}
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {menu && (
              <>
                <button
                  type="button"
                  aria-label={t("ai.close")}
                  className="absolute inset-0 z-20 cursor-default"
                  onClick={() => setMenu(false)}
                />
                <div className="absolute right-2 top-[48px] z-30 w-60 overflow-hidden rounded-[var(--radius)] border border-border/60 bg-surface py-1 shadow-xl">
                  <div className="flex items-center gap-1 px-3 py-1.5">
                    <span className="flex-1 text-sm">{t("ai.textSize")}</span>
                    <button
                      type="button"
                      onClick={() => zoomBy(-0.1)}
                      disabled={fontScale <= FS_MIN}
                      aria-label={t("ai.zoomOut")}
                      title={`${t("ai.zoomOut")} (Ctrl −)`}
                      className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-border/60 text-muted hover:text-fg hover:bg-surface-2 disabled:opacity-40"
                    >
                      <Minus className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => setFontScale(1)}
                      title={t("ai.zoomReset")}
                      className="w-11 text-center text-xs tnum text-muted hover:text-fg"
                    >
                      {pct}%
                    </button>
                    <button
                      type="button"
                      onClick={() => zoomBy(0.1)}
                      disabled={fontScale >= FS_MAX}
                      aria-label={t("ai.zoomIn")}
                      title={`${t("ai.zoomIn")} (Ctrl +)`}
                      className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-border/60 text-muted hover:text-fg hover:bg-surface-2 disabled:opacity-40"
                    >
                      <Plus className="h-3.5 w-3.5" />
                    </button>
                  </div>
                  <div className="my-1 border-t border-border/60" />
                  <button
                    type="button"
                    onClick={downloadMarkdown}
                    disabled={!activeId || messages.length === 0}
                    className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-sm hover:bg-surface-2 disabled:opacity-40 disabled:hover:bg-transparent"
                  >
                    <Download className="h-4 w-4 text-muted" />
                    {t("ai.exportMd")}
                  </button>
                  <button
                    type="button"
                    onClick={printChat}
                    disabled={!activeId || messages.length === 0}
                    className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-sm hover:bg-surface-2 disabled:opacity-40 disabled:hover:bg-transparent"
                  >
                    <Printer className="h-4 w-4 text-muted" />
                    {t("ai.exportPdf")}
                  </button>
                </div>
              </>
            )}

            <div className="relative flex-1 min-h-0 flex flex-col">
              {!atBottom && messages.length > 0 && (
                <button
                  type="button"
                  onClick={() => endRef.current?.scrollIntoView({ behavior: "smooth", block: "end" })}
                  aria-label={t("ai.jumpLatest")}
                  title={t("ai.jumpLatest")}
                  className="absolute bottom-3 left-1/2 z-10 inline-flex h-9 w-9 -translate-x-1/2 items-center justify-center rounded-full border border-border/60 bg-surface shadow-lg hover:bg-surface-2"
                >
                  <ArrowDown className="h-4 w-4" />
                </button>
              )}
              <div
                className="flex-1 min-h-0 overflow-y-auto px-4 py-5 sm:px-5"
                onScroll={(e) => {
                  const el = e.currentTarget;
                  const bottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
                  if (bottom !== atBottom) setAtBottom(bottom);
                }}
              >
                <OpenFigureContext.Provider value={setLightbox}>
                <div ref={logRef} className={cn("flex flex-col gap-7", column)}>
                  {!activeId && !sending && (
                    <div className="flex flex-col items-start gap-3 pt-2">
                      <span className="inline-flex h-9 w-9 items-center justify-center rounded-full bg-surface-2">
                        <Sparkles className="h-4 w-4" />
                      </span>
                      <p className="text-sm text-muted">{t("ai.emptyChat")}</p>
                      {(ctx.path || ctx.selection || images.length > 0) && (
                        <div className="flex flex-wrap gap-2">
                          {(["suggestExplain", "suggestSteps", "suggestQuiz", "suggestSummary"] as const).map((k) => (
                            <button
                              key={k}
                              type="button"
                              onClick={() => askNow(t(`ai.${k}`))}
                              disabled={imagesBlocked}
                              className="rounded-full border border-border/60 px-3 py-1.5 text-sm hover:bg-surface-2 disabled:opacity-50"
                            >
                              {t(`ai.${k}`)}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                  {activeId && chat.isPending && <Loader2 className="h-4 w-4 animate-spin text-muted" />}
                  {messages.map((m, i) => {
                    const prev = messages[i - 1];
                    const isLast = i === messages.length - 1;
                    return (
                      <Message
                        key={m.id}
                        m={m}
                        // An answer links to the file and page its question was about.
                        source={m.role !== "user" && prev?.role === "user" ? prev.context : null}
                        copied={copied === `m${m.id}`}
                        onCopy={() => void copy(`m${m.id}`, m.content)}
                        onEdit={m.role === "user" ? () => editQuestion(m) : undefined}
                        onRegenerate={
                          isLast && m.role !== "user" && prev?.role === "user" && !send.isPending
                            ? () => void regenerate(prev)
                            : undefined
                        }
                        onImage={openImage}
                        onOpenPage={showPage}
                      />
                    );
                  })}
                  {showOptimistic && sending && (
                    <Message
                      m={{
                        id: -1,
                        role: "user",
                        content: sending.question,
                        provider: sending.provider,
                        model: sending.model,
                        context: null,
                        created_at: "",
                        author_name: null,
                        images: [],
                      }}
                      localImages={sending.images}
                      onImage={openImage}
                      onOpenPage={showPage}
                    />
                  )}
                  {sending && (
                    <p className="flex items-center gap-2 text-sm text-muted">
                      <Loader2 className="h-4 w-4 animate-spin" />
                      {t("ai.thinking", { name: PROVIDER_LABELS[sending.provider] })}
                    </p>
                  )}
                  {othersPending && (
                    <p data-noprint className="flex items-center gap-2 text-sm text-muted">
                      <Loader2 className="h-4 w-4 animate-spin" />
                      {stopped ? t("ai.stillWorking") : t("ai.waitingForOther")}
                    </p>
                  )}
                  {sendError && <p className="text-sm text-critical">{sendError}</p>}
                  <div ref={endRef} />
                </div>
                </OpenFigureContext.Provider>
              </div>
            </div>

            <div className="border-t border-border/60 p-3">
              <div className={cn("flex flex-col gap-2", column)}>
                {(ctx.path || ctx.selection) && (
                  <div className="flex flex-col gap-1.5 text-xs text-muted">
                    {ctx.path && (
                      <div className="flex items-center gap-2">
                        <span className="truncate flex-1" title={ctx.path}>
                          {t("ai.file", { name: ctx.path.split("/").pop() })}
                        </span>
                        {isPdf && (
                          <label className="flex items-center gap-1 shrink-0">
                            {t("ai.page")}
                            <input
                              type="number"
                              min={1}
                              value={page}
                              onChange={(e) => setPage(e.target.value)}
                              placeholder={t("ai.pageAll")}
                              className="w-16 rounded border border-border/60 bg-surface-2 px-1.5 py-0.5 text-fg"
                            />
                          </label>
                        )}
                        <button
                          type="button"
                          onClick={() => setCtx({})}
                          aria-label={t("ai.removeContext")}
                          title={t("ai.removeContext")}
                          className="p-0.5 hover:text-fg"
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    )}
                    {ctx.selection && (
                      <blockquote className="border-l-2 border-border pl-2 line-clamp-3 whitespace-pre-wrap">
                        {ctx.selection}
                      </blockquote>
                    )}
                  </div>
                )}
                {images.length > 0 && (
                  <div className="flex flex-wrap gap-2">
                    {images.map((img, i) => (
                      <div key={img.url} className="relative">
                        <img
                          src={img.url}
                          alt=""
                          title={img.snap ? t("ai.selectionPicture") : undefined}
                          onClick={() => openImage(img.url)}
                          className={cn(
                            "h-16 max-w-[10rem] cursor-zoom-in rounded-md border border-border/60 bg-white",
                            img.snap ? "w-auto object-contain" : "w-16 object-cover"
                          )}
                        />
                        <button
                          type="button"
                          aria-label={t("ai.removeImage")}
                          onClick={() => setImages((cur) => cur.filter((_, j) => j !== i))}
                          className="absolute -top-1.5 -right-1.5 h-5 w-5 rounded-full bg-fg text-bg inline-flex items-center justify-center"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
                {course && canReadFolder && (
                  <label className="flex items-center gap-2 text-xs text-muted cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={courseFiles}
                      onChange={(e) => setCourseFiles(e.target.checked)}
                      className="accent-current"
                    />
                    <FolderOpen className="h-3.5 w-3.5" />
                    <span className="truncate">{t("ai.courseFiles", { course })}</span>
                  </label>
                )}
                {!canReadFolder && (course || images.length > 0) && (
                  <p className={cn("text-xs", imagesBlocked ? "text-critical" : "text-muted")}>
                    {t(imagesBlocked ? "ai.imagesNeedClaude" : "ai.geminiNoFiles")}
                  </p>
                )}
                <div className="rounded-xl border border-border/60 bg-surface-2 transition-colors focus-within:border-fg/40">
                  <textarea
                    ref={inputRef}
                    value={question}
                    onChange={(e) => setQuestion(e.target.value)}
                    onPaste={onPaste}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                        e.preventDefault();
                        sendNow();
                      }
                    }}
                    rows={2}
                    placeholder={t("ai.placeholder")}
                    title={t("ai.placeholderHint")}
                    className="block w-full resize-none bg-transparent px-3 pt-2.5 pb-1 text-[15px] outline-none placeholder:text-muted"
                  />
                  <div className="flex items-center gap-1 px-1.5 pb-1.5">
                    <select
                      value={currentProvider}
                      onChange={(e) => setSavedProvider(e.target.value as ProviderId)}
                      aria-label={t("ai.provider")}
                      className="rounded-md bg-transparent px-1.5 py-1 text-xs text-muted hover:bg-surface-3 hover:text-fg"
                    >
                      {installed.map((p) => (
                        <option key={p.id} value={p.id}>
                          {PROVIDER_LABELS[p.id]}
                        </option>
                      ))}
                    </select>
                    <select
                      value={model}
                      onChange={(e) => setChosenModels({ ...chosenModels, [currentProvider]: e.target.value })}
                      aria-label={t("ai.model")}
                      disabled={modelOptions.length <= 1}
                      className="min-w-0 max-w-[12rem] truncate rounded-md bg-transparent px-1.5 py-1 text-xs text-muted hover:bg-surface-3 hover:text-fg disabled:opacity-60 disabled:hover:bg-transparent"
                    >
                      {(modelOptions.length ? modelOptions : [{ id: "", label: "" }]).map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.id ? m.label : t("ai.modelDefault")}
                        </option>
                      ))}
                    </select>
                    <span className="flex-1" />
                    <button
                      type="button"
                      onClick={() => fileRef.current?.click()}
                      aria-label={t("ai.attach")}
                      title={t("ai.attach")}
                      className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-muted hover:text-fg hover:bg-surface-3"
                    >
                      <ImagePlus className="h-4 w-4" />
                    </button>
                    <input
                      ref={fileRef}
                      type="file"
                      accept="image/*"
                      multiple
                      className="hidden"
                      onChange={(e) => {
                        const files = Array.from(e.target.files ?? []);
                        e.target.value = "";
                        void addImages(files);
                      }}
                    />
                    {send.isPending ? (
                      <button
                        type="button"
                        onClick={stop}
                        aria-label={t("ai.stop")}
                        title={t("ai.stop")}
                        className="inline-flex h-8 items-center justify-center gap-1.5 rounded-lg bg-fg px-3 text-sm text-bg hover:opacity-90"
                      >
                        <Square className="h-3.5 w-3.5 fill-current" />
                        <span className="hidden sm:inline">{t("ai.stop")}</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={sendNow}
                        disabled={!question.trim() || imagesBlocked}
                        aria-label={t("ai.send")}
                        className="inline-flex h-8 w-8 items-center justify-center rounded-lg bg-fg text-bg disabled:opacity-40"
                      >
                        <Send className="h-4 w-4" />
                      </button>
                    )}
                  </div>
                </div>
              </div>
            </div>

            {lightbox && (
              // The whole window, not just the panel: diagrams and pictures need the room.
              // Click the picture to switch between fitting the screen and its full size
              // (then scroll around it); click outside, × or Esc to close.
              <div
                role="dialog"
                aria-modal="true"
                className={cn(
                  "fixed inset-0 z-[80] overflow-auto bg-black/85 animate-in fade-in-0 duration-150",
                  lightboxFull ? "p-6" : "flex items-center justify-center p-6"
                )}
                onClick={() => setLightbox(null)}
              >
                <div
                  onClick={(e) => {
                    e.stopPropagation();
                    setLightboxFull((v) => !v);
                  }}
                  className={cn(
                    "mx-auto rounded-lg",
                    lightboxFull ? "w-max cursor-zoom-out" : "cursor-zoom-in",
                    "svg" in lightbox ? "ai-figure-themed border border-border/60 p-5" : "bg-white"
                  )}
                >
                  {"svg" in lightbox ? (
                    // mermaid's own sanitized output, drawn large.
                    <div
                      className={cn("ai-lightbox-svg", lightboxFull && "ai-lightbox-svg-full")}
                      dangerouslySetInnerHTML={{ __html: lightbox.svg }}
                    />
                  ) : (
                    <img
                      src={lightbox.src}
                      alt=""
                      className={cn(
                        "block rounded-lg",
                        lightboxFull ? "max-w-none" : "max-h-[calc(100dvh-3rem)] max-w-[calc(100vw-3rem)] object-contain",
                        // An SVG has no natural size: give it one so "full size" is large.
                        lightbox.src.startsWith("data:image/svg") && (lightboxFull ? "w-[1600px]" : "min-w-[min(900px,calc(100vw-3rem))]")
                      )}
                    />
                  )}
                </div>
                <button
                  type="button"
                  aria-label={t("ai.close")}
                  title={`${t("ai.close")} (Esc)`}
                  className="fixed right-4 top-4 inline-flex h-10 w-10 items-center justify-center rounded-full bg-black/70 text-white hover:bg-black"
                  onClick={() => setLightbox(null)}
                >
                  <X className="h-5 w-5" />
                </button>
              </div>
            )}
          </section>
        </div>
      )}
    </>
  );
}

/** Small buttons next to a message (copy, edit, ask again): shown on hover, always on touch screens. */
function Actions({ children }: { children: React.ReactNode }) {
  return (
    <div
      data-noprint
      className="flex items-center gap-0.5 opacity-0 transition-opacity duration-150 group-hover/msg:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100"
    >
      {children}
    </div>
  );
}

function ActionBtn({ label, onClick, children }: { label: string; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      title={label}
      className="inline-flex h-7 w-7 items-center justify-center rounded-md text-muted hover:bg-surface-2 hover:text-fg"
    >
      {children}
    </button>
  );
}

/** "slides.pdf · p. 12" chip: opens the file in the viewer at that page. */
function SourceLink({
  ctx,
  onOpenPage,
}: {
  ctx: NonNullable<ChatMessage["context"]>;
  onOpenPage: (path: string, page?: number) => void;
}) {
  const { t } = useTranslation();
  const name = ctx.path!.split("/").pop();
  return (
    <button
      type="button"
      onClick={() => onOpenPage(ctx.path!, ctx.page)}
      title={`${t("ai.openFile")} — ${ctx.path}`}
      className="inline-flex max-w-full items-center gap-1.5 self-start rounded-md border border-border/60 bg-surface/60 px-2 py-1 text-[12px] leading-none text-muted transition-colors hover:border-border-strong hover:text-fg"
    >
      <FileText className="h-3.5 w-3.5 shrink-0" />
      <span className="truncate">{name}</span>
      {ctx.page ? <span className="shrink-0 tnum">· {t("ai.pageShort", { page: ctx.page })}</span> : null}
    </button>
  );
}

const bodySize = { fontSize: "calc(15px * var(--ai-fs, 1))" };

function Message({
  m,
  localImages,
  source,
  copied,
  onCopy,
  onEdit,
  onRegenerate,
  onImage,
  onOpenPage,
}: {
  m: ChatMessage;
  localImages?: PastedImage[];
  source?: ChatMessage["context"];
  copied?: boolean;
  onCopy?: () => void;
  onEdit?: () => void;
  onRegenerate?: () => void;
  onImage: (url: string) => void;
  onOpenPage: (path: string, page?: number) => void;
}) {
  const { t } = useTranslation();
  const copyBtn = onCopy && (
    <ActionBtn label={copied ? t("ai.copied") : t("ai.copy")} onClick={onCopy}>
      {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
    </ActionBtn>
  );
  const regenBtn = onRegenerate && (
    <ActionBtn label={t("ai.regenerate")} onClick={onRegenerate}>
      <RefreshCw className="h-3.5 w-3.5" />
    </ActionBtn>
  );

  if (m.role === "user") {
    const ctx = m.context;
    const hasImages = m.images.length > 0 || (localImages?.length ?? 0) > 0;
    return (
      <div className="group/msg flex flex-col items-end gap-1 pl-8">
        <div className="flex max-w-full flex-col gap-2 rounded-2xl rounded-br-md bg-surface-2 px-3.5 py-2.5">
          {ctx?.path && <SourceLink ctx={ctx} onOpenPage={onOpenPage} />}
          {ctx?.selection && (
            <blockquote className="border-l-2 border-border-strong pl-2.5 text-[13px] leading-snug text-muted line-clamp-4 whitespace-pre-wrap">
              {ctx.selection}
            </blockquote>
          )}
          {hasImages && (
            <div className="flex flex-wrap gap-2">
              {m.images.map((id) => (
                <button key={id} type="button" onClick={() => onImage(`${API_BASE}/api/ai/images/${id}`)} className="cursor-zoom-in">
                  <img
                    src={`${API_BASE}/api/ai/images/${id}`}
                    alt=""
                    className="max-h-32 max-w-[11rem] rounded-lg border border-border/60 bg-white object-contain"
                  />
                </button>
              ))}
              {localImages?.map((img) => (
                <img
                  key={img.url}
                  src={img.url}
                  alt=""
                  className="max-h-32 max-w-[11rem] rounded-lg border border-border/60 bg-white object-contain opacity-70"
                />
              ))}
            </div>
          )}
          <div style={bodySize} className="leading-relaxed whitespace-pre-wrap break-words">
            {m.content}
          </div>
        </div>
        <div className="flex items-center gap-1.5">
          {m.id !== -1 && (
            <Actions>
              {copyBtn}
              {onEdit && (
                <ActionBtn label={t("ai.edit")} onClick={onEdit}>
                  <Pencil className="h-3.5 w-3.5" />
                </ActionBtn>
              )}
            </Actions>
          )}
          <span className="pr-1 text-[11px] text-muted">{m.author_name ?? t("ai.you")}</span>
        </div>
      </div>
    );
  }

  if (m.role === "error") {
    return (
      <div className="group/msg flex gap-3">
        <span className="mt-0.5 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-critical/15 text-critical">
          <AlertTriangle className="h-3.5 w-3.5" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="rounded-lg border border-critical/30 bg-critical/10 px-3 py-2 text-sm text-critical whitespace-pre-wrap">
            {m.content}
          </p>
          {regenBtn && (
            <div className="mt-1">
              <Actions>{regenBtn}</Actions>
            </div>
          )}
        </div>
      </div>
    );
  }

  const u = m.usage;
  const modelName = u?.model || m.model;
  return (
    <div className="group/msg flex gap-3">
      <span className="mt-0.5 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-border/60 bg-surface-2">
        <Sparkles className="h-3.5 w-3.5" />
      </span>
      <div className="min-w-0 flex-1 flex flex-col gap-1.5">
        <div className="flex h-7 items-center gap-1.5 text-[12px]">
          <span className="font-medium text-fg-dim">{m.provider ? PROVIDER_LABELS[m.provider] : "AI"}</span>
          {modelName && <span className="truncate text-muted">{modelName}</span>}
        </div>
        <Markdown text={m.content} />
        <div className="-ml-1.5 flex min-h-7 flex-wrap items-center gap-x-2 gap-y-1">
          <Actions>
            {copyBtn}
            {regenBtn}
          </Actions>
          {source?.path && <SourceLink ctx={source} onOpenPage={onOpenPage} />}
          {u && (
            <span
              className="text-[11px] text-subtle tnum"
              title={t("ai.tokensDetail", {
                input: u.input.toLocaleString(),
                cached: u.cache_read.toLocaleString(),
                output: u.output.toLocaleString(),
                thinking: u.thinking.toLocaleString(),
              })}
            >
              {t("ai.tokens", { input: fmtTokens(u.input), output: fmtTokens(u.output) })}
            </span>
          )}
        </div>
      </div>
    </div>
  );
}
