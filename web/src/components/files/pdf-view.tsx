import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { toast } from "sonner";
import {
  Camera,
  Download,
  Eraser,
  FilePlus2,
  Highlighter,
  ImageDown,
  ImagePlus,
  LassoSelect,
  LayoutGrid,
  ChevronLeft,
  ChevronRight,
  Circle,
  Minus,
  MoveUpRight,
  Plus,
  Loader2,
  PenLine,
  Shapes,
  Square,
  TextCursor,
  Trash2,
  Triangle,
  Type,
  Undo2,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { API_BASE, api, apiFetch } from "@/lib/api";
import { GOTO_PAGE_EVENT, setOpenPage, takePendingPage } from "@/lib/ai";
import { cn } from "@/lib/cn";
import {
  addPoint, cancelPan, clearLive, endPan, movePan, paintLive, panActive, panning,
  penActive, penTouched, polyD, prepareLive, recognizeShape, shapePts, startPan, stopGlide, strokeD,
  type LiveStroke, type ShapeKind,
} from "@/lib/ink";
import { PAPER_KINDS, drawPaper, layerPath, paperLayers, paperOf, type PaperKind } from "@/lib/paper";

/* PDF viewer + notes (GoodNotes-style). pdf.js draws each page on a canvas
 * with a transparent text layer (selectable, for Ask AI); an SVG overlay on
 * top holds the user's ink, images and text. Notes are saved per user via
 * /api/notes (never into the PDF); Export flattens them into a copy.
 * Coordinates are PDF points, origin top-left — see app/routers/notes.py. */

type PdfJs = typeof import("pdfjs-dist");
// sh: a shape: its points are joined by straight lines instead of a smooth curve.
type Stroke = { id?: string; c: string; w: number; hl?: boolean; sh?: boolean; pts: number[] };
type Item =
  | { id?: string; t: "img"; src: string; x: number; y: number; w: number; h: number }
  // w/h: the text box (wraps at w). Notes saved before boxes existed have neither.
  | { id?: string; t: "text"; text: string; x: number; y: number; w?: number; h?: number; size: number; c: string };
type Active = { slot: string; i: number; editing?: boolean } | null;
type PageNotes = { strokes?: Stroke[]; items?: Item[] };
type Notes = { layout?: string[]; pages: Record<string, PageNotes> };
type Tool = "select" | "pen" | "hl" | "shape" | "eraser" | "text" | "lasso";

// prettier-ignore
const PEN_COLORS = [
  "#111827", "#6b7280", "#ffffff", "#dc2626", "#ea580c", "#ca8a04",
  "#16a34a", "#0d9488", "#0284c7", "#2563eb", "#7c3aed", "#db2777", "#92400e",
];
const HL_COLORS = ["#facc15", "#fb923c", "#4ade80", "#22d3ee", "#60a5fa", "#c084fc", "#f472b6"];
// Stroke widths in PDF points (the middle one is the default).
const PEN_SIZES = [0.8, 1.8, 3, 4.5, 7];
const HL_SIZES = [8, 14, 22, 32];
// Eraser radius in PDF points (the middle one is the default).
const ERASER_SIZES = [4, 8, 16];
// Holding the pen still this long at the end of a stroke turns it into a clean shape.
const HOLD_MS = 550;
const SHAPES: { kind: ShapeKind; label: string; icon: typeof Minus }[] = [
  { kind: "line", label: "Line (Shift: 45° steps)", icon: Minus },
  { kind: "arrow", label: "Arrow", icon: MoveUpRight },
  { kind: "rect", label: "Rectangle (Shift: square)", icon: Square },
  { kind: "ellipse", label: "Ellipse (Shift: circle)", icon: Circle },
  { kind: "triangle", label: "Triangle", icon: Triangle },
];
const pageNumber = (slot: string) => (/^p\d+$/.test(slot) ? Number(slot.slice(1)) : null);
const round = (v: number) => Math.round(v * 10) / 10;
const MIN_ZOOM = 0.4;
const MAX_ZOOM = 5;
// Per page; keeps memory sane at high zoom. Tablets get less: iPad Safari blanks
// canvases (or reloads the tab) once they add up to a few hundred MB.
const MAX_CANVAS_PIXELS = typeof navigator !== "undefined" && navigator.maxTouchPoints > 1 ? 8_000_000 : 16_000_000;

/** `focused`: with several files open (viewer tabs, side by side), only the
 *  focused one reacts to paste, keyboard shortcuts and reports its page to Ask AI. */
export function PdfView({ url, path, focused = true }: { url: string; path: string; focused?: boolean }) {
  const scrollerRef = useRef<HTMLDivElement>(null);
  const focusedRef = useRef(focused);
  focusedRef.current = focused;
  const [pdfjs, setPdfjs] = useState<PdfJs | null>(null);
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  const [size, setSize] = useState({ w: 0, h: 0 }); // page 1, points
  const [fit, setFit] = useState(1); // scale that fits the page width
  const [zoom, setZoom] = useState(1); // user zoom on top of `fit`
  const scale = fit * zoom;
  const zoomRef = useRef(1);
  const anchor = useRef<{ fx: number; fy: number; sx: number; sy: number; ratio: number } | null>(null);
  const [pageLabel, setPageLabel] = useState("");
  const [failed, setFailed] = useState(false);

  // Notes are shared with everyone who can open this file (see app/routers/notes.py).
  // `base` is the server's copy at `version`; `pending` are my changes not yet sent.
  // What's shown = base + pending. Others' changes arrive by polling.
  const [notes, setNotes] = useState<Notes | null>(null);
  const notesRef = useRef<Notes | null>(null);
  const base = useRef<Notes | null>(null);
  const version = useRef(0);
  const pending = useRef<Op[]>([]);
  const inflight = useRef(false);
  const history = useRef<Op[][]>([]); // per step: the ops that revert one of *my* changes
  const flushTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const defaultLayout = useRef<string[]>([]);
  const [saveState, setSaveState] = useState<"saved" | "saving" | "error">("saved");
  const [loadFailed, setLoadFailed] = useState(false);

  // With an Apple Pencil, open ready to write.
  const [tool, setTool] = useState<Tool>(() => (pencilOnly() ? "pen" : "select"));
  const [penColor, setPenColor] = useState(PEN_COLORS[0]);
  const [hlColor, setHlColor] = useState(HL_COLORS[0]);
  const [penWidth, setPenWidth] = useState(PEN_SIZES[1]);
  const [hlWidth, setHlWidth] = useState(HL_SIZES[1]);
  const [shapeKind, setShapeKind] = useState<ShapeKind>("rect");
  const [eraseWhole, setEraseWhole] = useState(true);
  const [eraserSize, setEraserSize] = useState(ERASER_SIZES[1]);
  const [paperMenu, setPaperMenu] = useState(false);
  const [managing, setManaging] = useState(false);
  const currentSlot = useRef("p1");
  const fileInput = useRef<HTMLInputElement>(null);

  // ── Load the PDF ──
  useEffect(() => {
    let cancelled = false;
    let task: ReturnType<PdfJs["getDocument"]> | undefined;
    (async () => {
      const lib = await import("pdfjs-dist"); // own chunk: only loaded when a PDF opens
      lib.GlobalWorkerOptions.workerSrc = workerUrl;
      task = lib.getDocument({ url, withCredentials: true });
      const d = await task.promise;
      if (cancelled) return;
      const vp = (await d.getPage(1)).getViewport({ scale: 1 });
      setSize({ w: vp.width, h: vp.height });
      setPdfjs(lib);
      setDoc(d);
    })().catch(() => !cancelled && setFailed(true));
    return () => {
      cancelled = true;
      void task?.destroy();
      setOpenPage(null);
    };
  }, [url]);

  // ── Shared notes: load, send my changes, pick up others' ──
  const show = useCallback((n: Notes) => {
    notesRef.current = n;
    setNotes(n);
  }, []);

  useEffect(() => {
    let cancelled = false;
    base.current = null;
    pending.current = [];
    history.current = [];
    let retry: ReturnType<typeof setTimeout> | undefined;
    // Until the notes load there is nothing to draw on: writing on a blank
    // stand-in would never be saved.
    const load = () =>
      api
        .get<{ version: number; data: Notes }>("/api/notes", { path })
        .then((r) => {
          if (cancelled) return;
          base.current = r.data;
          version.current = r.version;
          setLoadFailed(false);
          show(r.data);
        })
        .catch(() => {
          if (cancelled) return;
          setLoadFailed(true);
          retry = setTimeout(load, 3000);
        });
    void load();
    return () => {
      cancelled = true;
      clearTimeout(retry);
    };
  }, [path, show]);

  const flushRef = useRef<() => Promise<void>>(async () => {});
  // Not a debounce: while writing, strokes follow each other too closely for a
  // restarting timer to ever fire.
  const schedule = useCallback((delay = 400) => {
    flushTimer.current ??= setTimeout(() => {
      flushTimer.current = undefined;
      void flushRef.current();
    }, delay);
  }, []);
  useEffect(() => {
    flushRef.current = async () => {
      if (inflight.current || !pending.current.length || !base.current) return;
      inflight.current = true;
      setSaveState("saving");
      const sent = pending.current.slice(0, 500); // the server caps a request
      pending.current = pending.current.slice(sent.length);
      let ok = false;
      try {
        const r = await apiFetch<{ version: number; data?: Notes }>("/api/notes/ops", {
          method: "POST",
          body: { path, base: version.current, ops: sent },
        });
        version.current = r.version;
        if (r.data) {
          // Someone else changed it meanwhile: rebuild from the server's copy + my unsent changes.
          base.current = r.data;
          show(reuseUnchanged(applyOps(r.data, pending.current), notesRef.current));
        } else {
          base.current = applyOps(base.current, sent);
        }
        setSaveState(pending.current.length ? "saving" : "saved");
        ok = true;
      } catch {
        pending.current = [...sent, ...pending.current]; // retry with the next change / tick
        setSaveState("error");
      } finally {
        inflight.current = false;
        if (pending.current.length) schedule(ok ? 400 : 3000);
      }
    };
  }, [path, show, schedule]);
  useEffect(() => () => void flushRef.current(), []); // send what's left when the viewer closes
  useEffect(() => {
    // Switching apps on the iPad may suspend the tab: save right away.
    const onHide = () => document.hidden && void flushRef.current();
    const onLeave = (e: BeforeUnloadEvent) => {
      if (pending.current.length || inflight.current) e.preventDefault();
    };
    document.addEventListener("visibilitychange", onHide);
    window.addEventListener("beforeunload", onLeave);
    return () => {
      document.removeEventListener("visibilitychange", onHide);
      window.removeEventListener("beforeunload", onLeave);
    };
  }, []);

  // Poll for the other person's changes (every 3 s while visible and idle).
  useEffect(() => {
    const t = setInterval(async () => {
      if (document.hidden || inflight.current || pending.current.length || !base.current) return;
      const el = scrollerRef.current; // a tab behind the active one doesn't need to poll
      if (el && getComputedStyle(el).visibility === "hidden") return;
      try {
        const r = await api.get<{ version: number; data?: Notes }>("/api/notes", { path, since: version.current });
        // `<=`: a reply that was slow to arrive can be older than what I've since saved;
        // applying it would make fresh strokes vanish.
        if (!r.data || r.version <= version.current || inflight.current || pending.current.length) return;
        version.current = r.version;
        base.current = r.data;
        show(reuseUnchanged(r.data, notesRef.current));
      } catch {
        /* offline for a moment; next tick retries */
      }
    }, 3000);
    return () => clearInterval(t);
  }, [path, show]);

  const update = useCallback(
    (fn: (n: Notes) => Notes, mergeUndo = false) => {
      const prev = notesRef.current;
      if (!prev) return;
      const next = withIds(fn(prev));
      const ops = diffNotes(prev, next, defaultLayout.current);
      if (!ops.length) return;
      const revert = diffNotes(next, prev, defaultLayout.current);
      if (mergeUndo && history.current.length) history.current.push([...revert, ...history.current.pop()!]);
      else history.current.push(revert);
      if (history.current.length > 100) history.current.shift();
      pending.current.push(...ops);
      show(next);
      schedule();
    },
    [show, schedule]
  );
  // The selected image/text box (one at a time, across pages); `editing` = typing in it.
  const [active, setActive] = useState<Active>(null);
  const activeRef = useRef<Active>(null);
  useEffect(() => {
    activeRef.current = active;
  }, [active]);

  // Undo reverts only my own last change — never the other person's.
  const undo = useCallback(() => {
    const inv = history.current.pop();
    if (!inv || !notesRef.current) return;
    setActive(null); // indices may no longer match
    pending.current.push(...inv);
    show(applyOps(notesRef.current, inv));
    schedule();
  }, [show, schedule]);

  const numPages = doc?.numPages ?? 0;
  useEffect(() => {
    defaultLayout.current = Array.from({ length: numPages }, (_, i) => `p${i + 1}`);
  }, [numPages]);
  const layoutOf = useCallback(
    (n: Notes) => n.layout ?? Array.from({ length: numPages }, (_, i) => `p${i + 1}`),
    [numPages]
  );
  const layout = notes ? layoutOf(notes) : [];

  const updatePage = useCallback(
    (slot: string, fn: (p: PageNotes) => PageNotes, mergeUndo?: boolean) =>
      update((n) => ({ ...n, pages: { ...n.pages, [slot]: fn(n.pages[slot] ?? {}) } }), mergeUndo),
    [update]
  );

  function addPage(kind: PaperKind = "blank", after = currentSlot.current) {
    const slot = `b:${Math.random().toString(36).slice(2, 8)}${kind === "blank" ? "" : `.${kind}`}`;
    update((n) => {
      const l = [...layoutOf(n)];
      l.splice(l.indexOf(after) + 1, 0, slot);
      return { ...n, layout: l };
    });
    setTimeout(() => scrollerRef.current?.querySelector(`[data-slot="${slot}"]`)?.scrollIntoView({ behavior: "smooth" }), 50);
  }
  function removePage(slot: string) {
    update((n) => {
      const pages = { ...n.pages };
      if (!pageNumber(slot)) delete pages[slot]; // a PDF page keeps its notes (undo / restore)
      return { ...n, layout: layoutOf(n).filter((s) => s !== slot), pages };
    });
  }

  function movePage(slot: string, to: number) {
    update((n) => {
      const l = layoutOf(n).filter((s) => s !== slot);
      l.splice(Math.max(0, Math.min(l.length, to)), 0, slot);
      return { ...n, layout: l };
    });
  }
  function goToPage(slot: string) {
    setManaging(false);
    setTimeout(() => scrollerRef.current?.querySelector(`[data-slot="${slot}"]`)?.scrollIntoView(), 50);
  }

  /** Add an image to `slot` (default: the page in view), centred on `at` (default: upper middle), and select it. */
  const insertImage = useCallback(
    async (file: Blob, slot = currentSlot.current, at?: [number, number]) => {
      const img = await downscale(file);
      const w = Math.min(size.w * 0.6, img.w);
      const h = (w * img.h) / img.w;
      const [cx, cy] = at ?? [size.w / 2, size.h * 0.15 + h / 2];
      const i = notesRef.current?.pages[slot]?.items?.length ?? 0;
      updatePage(slot, (p) => ({
        ...p,
        items: [...(p.items ?? []), { t: "img", src: img.src, x: round(cx - w / 2), y: round(cy - h / 2), w: round(w), h: round(h) }],
      }));
      setTool("select");
      setActive({ slot, i });
    },
    [size, updatePage]
  );

  // ── Zoom ──
  // Fit the page width to the window (re-fits when the window resizes).
  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller || !size.w) return;
    const refit = () => setFit(Math.min((scroller.clientWidth - 16) / size.w, 2));
    refit();
    const ro = new ResizeObserver(refit);
    ro.observe(scroller);
    return () => ro.disconnect();
  }, [size.w, doc]);

  /** Zoom to `next`, keeping the point under (clientX, clientY) — or the centre — still. */
  const zoomTo = useCallback((next: number, clientX?: number, clientY?: number) => {
    const scroller = scrollerRef.current;
    const z = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, next));
    if (!scroller || z === zoomRef.current) return;
    const r = scroller.getBoundingClientRect();
    const fx = clientX === undefined ? r.width / 2 : clientX - r.left;
    const fy = clientY === undefined ? r.height / 2 : clientY - r.top;
    anchor.current = { fx, fy, sx: scroller.scrollLeft, sy: scroller.scrollTop, ratio: z / zoomRef.current };
    zoomRef.current = z;
    setZoom(z);
  }, []);
  useLayoutEffect(() => {
    const a = anchor.current;
    const scroller = scrollerRef.current;
    if (!a || !scroller) return;
    anchor.current = null;
    scroller.scrollLeft = (a.sx + a.fx) * a.ratio - a.fx;
    scroller.scrollTop = (a.sy + a.fy) * a.ratio - a.fy;
  }, [zoom]);

  // Trackpad pinch / Ctrl+scroll (Chrome, Firefox), and pinch on Safari/iPad.
  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault(); // otherwise the browser zooms the whole app
      // Trackpad pinch sends small deltas, mouse wheels big ones: cap a notch at ~25%.
      const d = Math.max(-25, Math.min(25, e.deltaY));
      zoomTo(zoomRef.current * Math.exp(-d * 0.01), e.clientX, e.clientY);
    };
    let base = 1;
    type Gesture = Event & { scale: number; clientX: number; clientY: number };
    let ignore = false;
    const onGestureStart = (e: Event) => {
      e.preventDefault();
      ignore = penActive(); // the writing hand, not a pinch
      if (!ignore) cancelPan(); // two fingers zoom; stop the one-finger scroll
      base = zoomRef.current;
    };
    const onGesture = (e: Event) => {
      e.preventDefault();
      if (ignore || penActive()) return;
      const g = e as Gesture;
      zoomTo(base * g.scale, g.clientX, g.clientY);
    };
    scroller.addEventListener("wheel", onWheel, { passive: false });
    scroller.addEventListener("gesturestart", onGestureStart);
    scroller.addEventListener("gesturechange", onGesture);
    return () => {
      scroller.removeEventListener("wheel", onWheel);
      scroller.removeEventListener("gesturestart", onGestureStart);
      scroller.removeEventListener("gesturechange", onGesture);
    };
  }, [zoomTo, doc]);

  // Blocking selection on the page alone isn't enough on iPadOS: a Pencil or palm
  // there makes Safari select the nearest thing that allows it, up to the whole
  // sheet. So while drawing, nothing on screen is selectable.
  const inkMode = focused && tool !== "select";
  useEffect(() => {
    if (!inkMode) return;
    const root = document.documentElement;
    const visible = () => !!scrollerRef.current && getComputedStyle(scrollerRef.current).visibility !== "hidden";
    const block = (e: Event) => {
      const t = e.target instanceof Element ? e.target : (e.target as Node | null)?.parentElement;
      if (visible() && !t?.closest("input, textarea, [contenteditable], .ai-md")) e.preventDefault();
    };
    const sync = () => {
      const on = visible();
      root.classList.toggle("pdf-inking", on);
    };
    window.getSelection()?.removeAllRanges();
    sync();
    const t = setInterval(sync, 500); // the viewer can be tucked away without unmounting
    document.addEventListener("selectstart", block);
    return () => {
      clearInterval(t);
      document.removeEventListener("selectstart", block);
      root.classList.remove("pdf-inking");
    };
  }, [inkMode]);

  // The Pencil never selects, whatever the tool: a finger is for that.
  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    const control = (t: EventTarget | null) => !!(t as Element | null)?.closest?.("button, input, textarea, label");
    const blockStylus = (e: TouchEvent) => {
      const stylus = Array.from(e.changedTouches).some((t) => (t as Touch & { touchType?: string }).touchType === "stylus");
      if (stylus && e.cancelable && !control(e.target)) e.preventDefault();
    };
    // Reaching for a page with the Pencil while "Select text" is on means writing.
    const toPen = (e: PointerEvent) => {
      const el = e.target as Element;
      if (e.pointerType !== "pen" || control(el) || !el.closest("[data-slot]") || el.closest("image, foreignObject")) return;
      notePencil();
      window.getSelection()?.removeAllRanges();
      setTool((t) => (t === "select" ? "pen" : t));
    };
    scroller.addEventListener("touchstart", blockStylus, { passive: false });
    scroller.addEventListener("touchmove", blockStylus, { passive: false });
    scroller.addEventListener("pointerdown", toPen);
    return () => {
      scroller.removeEventListener("touchstart", blockStylus);
      scroller.removeEventListener("touchmove", blockStylus);
      scroller.removeEventListener("pointerdown", toPen);
    };
  }, []);

  // Paste an image (screenshot, copied picture) onto the current page; Cmd/Ctrl+Z undo.
  useEffect(() => {
    const inField = (t: EventTarget | null) => (t as HTMLElement)?.closest?.("input, textarea, [contenteditable]");
    const onPaste = (e: ClipboardEvent) => {
      if (!focusedRef.current || inField(e.target)) return;
      const file = Array.from(e.clipboardData?.files ?? []).find((f) => f.type.startsWith("image/"));
      if (file) {
        e.preventDefault();
        void insertImage(file);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (!focusedRef.current) return;
      const a = activeRef.current;
      if (a && !a.editing && !inField(e.target)) {
        if (e.key === "Backspace" || e.key === "Delete") {
          e.preventDefault();
          updatePage(a.slot, (p) => ({ ...p, items: (p.items ?? []).filter((_, j) => j !== a.i) }));
          setActive(null);
          return;
        }
        if (e.key === "Escape") {
          e.stopPropagation(); // deselect instead of closing the viewer
          setActive(null);
          return;
        }
      }
      if (!(e.metaKey || e.ctrlKey) || inField(e.target)) return;
      const zoomKeys: Record<string, number> = { "=": 1.25, "+": 1.25, "-": 0.8, "0": 0 };
      if (e.key === "z" && !e.shiftKey) {
        e.preventDefault();
        undo();
      } else if (e.key in zoomKeys) {
        e.preventDefault(); // instead of zooming the whole app
        const k = zoomKeys[e.key];
        zoomTo(k ? zoomRef.current * k : 1);
      }
    };
    window.addEventListener("paste", onPaste);
    window.addEventListener("keydown", onKey, true); // capture: before the viewer's Escape-to-close
    return () => {
      window.removeEventListener("paste", onPaste);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [insertImage, undo, zoomTo, updatePage]);

  // Track the page in view: for "add page after", pasting, Ask AI's page and the page counter.
  const notesLoaded = notes !== null;

  // "Open page N" from the Ask AI panel. The page's slot exists once the notes
  // (which hold the page layout) are loaded, so a request made earlier waits.
  useEffect(() => {
    if (!doc || !notesLoaded) return;
    const go = () => {
      const n = takePendingPage(path);
      if (n) setTimeout(() => scrollerRef.current?.querySelector(`[data-slot="p${n}"]`)?.scrollIntoView(), 50);
    };
    go();
    window.addEventListener(GOTO_PAGE_EVENT, go);
    return () => window.removeEventListener(GOTO_PAGE_EVENT, go);
  }, [doc, notesLoaded, path]);
  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller || !doc) return;
    const onScroll = () => {
      const mid = scroller.scrollTop + scroller.clientHeight / 2;
      const els = Array.from(scroller.querySelectorAll<HTMLElement>("[data-slot]"));
      const el = els.find((p) => p.offsetTop + p.offsetHeight > mid) ?? els[els.length - 1];
      if (!el) return;
      currentSlot.current = el.dataset.slot!;
      setPageLabel(`${els.indexOf(el) + 1} / ${els.length}`);
      const n = pageNumber(el.dataset.slot!);
      if (n && focusedRef.current) setOpenPage(n);
    };
    scroller.addEventListener("scroll", onScroll, { passive: true });
    onScroll();
    return () => scroller.removeEventListener("scroll", onScroll);
  }, [doc, notesLoaded, notes?.layout, focused]);

  async function exportPdf() {
    // Make sure my latest strokes are on the server before it renders the export.
    for (let i = 0; i < 50 && (pending.current.length || inflight.current); i++) {
      void flushRef.current();
      await new Promise((r) => setTimeout(r, 100));
    }
    window.location.href = `${API_BASE}/api/notes/export?path=${encodeURIComponent(path)}`;
  }

  const color = tool === "hl" ? hlColor : penColor;
  const width = tool === "hl" ? hlWidth : tool === "eraser" ? eraserSize : penWidth;
  function pickColor(c: string) {
    if (tool === "hl") return setHlColor(c);
    setPenColor(c);
    const a = active;
    if (a && notes?.pages[a.slot]?.items?.[a.i]?.t === "text") {
      updatePage(a.slot, (p) => ({ ...p, items: (p.items ?? []).map((it, j) => (j === a.i && it.t === "text" ? { ...it, c } : it)) }));
    }
  }
  const ready = doc && pdfjs && notes;

  return (
    <div className="relative h-full">
      <div ref={scrollerRef} className="h-full overflow-auto" onWheel={stopGlide}>
        {failed && <p className="p-6 text-sm text-critical">Couldn't render this PDF.</p>}
        {!ready && !failed && (
          <div className="py-10 flex flex-col items-center gap-2">
            <Loader2 className="h-5 w-5 animate-spin text-muted" />
            {loadFailed && <p className="text-sm text-critical">Couldn't load your notes — retrying…</p>}
          </div>
        )}
        {ready && (
          // w-max + min-w-full: centred when narrower than the window, scrollable sideways when zoomed in.
          <div className="w-max min-w-full flex flex-col items-center gap-3 px-2 py-3 pb-24">
            {layout.map((slot) => (
              <MemoPdfPage
                key={slot}
                pdfjs={pdfjs}
                doc={doc}
                slot={slot}
                scale={scale}
                size={size}
                notes={notes.pages[slot]}
                tool={tool}
                color={color}
                width={width}
                shape={shapeKind}
                eraseWhole={eraseWhole}
                scroller={scrollerRef}
                onChange={(fn, mergeUndo) => updatePage(slot, fn, mergeUndo)}
                onRemove={pageNumber(slot) ? undefined : () => removePage(slot)}
                active={active?.slot === slot ? active : null}
                setActive={(i, editing) => setActive(i === null ? null : { slot, i, editing })}
                onDropImage={(file, at) => void insertImage(file, slot, at)}
                focusedRef={focusedRef}
              />
            ))}
          </div>
        )}
      </div>

      {ready && managing && (
        <PageManager
          doc={doc}
          size={size}
          layout={layout}
          notes={notes}
          current={currentSlot.current}
          onMove={movePage}
          onRemove={removePage}
          onAdd={addPage}
          onGo={goToPage}
          onClose={() => setManaging(false)}
        />
      )}

      {ready && (
        <div className="absolute top-3 right-4 z-10 flex items-center gap-0.5 rounded-full border border-border/60 bg-surface/95 px-1 py-1 shadow-lg text-xs">
          <ToolButton label="Zoom out (⌘−)" onClick={() => zoomTo(zoom * 0.8)} icon={ZoomOut} />
          <button
            type="button"
            title="Fit width (⌘0)"
            onClick={() => zoomTo(1)}
            className="min-w-[3.25rem] h-9 rounded-full tabular-nums text-muted hover:text-fg hover:bg-surface-2"
          >
            {Math.round(zoom * 100)}%
          </button>
          <ToolButton label="Zoom in (⌘+)" onClick={() => zoomTo(zoom * 1.25)} icon={ZoomIn} />
          {pageLabel && <span className="px-2 tabular-nums text-muted">{pageLabel}</span>}
        </div>
      )}

      {ready && (
        <div className="absolute bottom-4 left-1/2 -translate-x-1/2 z-10 flex flex-col items-center gap-1.5 max-w-[calc(100%-5.5rem)]">
          {tool === "eraser" && (
            <div className="flex flex-wrap items-center justify-center gap-1.5 rounded-2xl border border-border/60 bg-surface px-2 py-1.5 shadow-lg">
              {(
                [
                  [true, "Whole line", "Touching a line erases all of it"],
                  [false, "Partial", "Erases only the part you rub over"],
                ] as const
              ).map(([whole, label, hint]) => (
                <button
                  key={label}
                  type="button"
                  title={hint}
                  aria-pressed={eraseWhole === whole}
                  onClick={() => setEraseWhole(whole)}
                  className={cn(
                    "h-7 rounded-full px-3 text-xs",
                    eraseWhole === whole ? "bg-fg/15 ring-1 ring-fg/40 text-fg" : "text-muted hover:bg-surface-2 hover:text-fg"
                  )}
                >
                  {label}
                </button>
              ))}
              <span className="mx-1 h-6 w-px self-center bg-border/60" />
              {ERASER_SIZES.map((w) => (
                <button
                  key={w}
                  type="button"
                  title={`Eraser size ${w}`}
                  aria-label={`Eraser size ${w}`}
                  onClick={() => setEraserSize(w)}
                  className={cn(
                    "h-7 w-7 inline-flex items-center justify-center rounded-full",
                    eraserSize === w ? "bg-fg/15 ring-1 ring-fg/40" : "hover:bg-surface-2"
                  )}
                >
                  <span className="block rounded-full border border-fg/60" style={{ width: Math.min(20, 3 + w), height: Math.min(20, 3 + w) }} />
                </button>
              ))}
            </div>
          )}
          {(tool === "pen" || tool === "hl" || tool === "shape" || tool === "text" || (active && notes?.pages[active.slot]?.items?.[active.i]?.t === "text")) && (
            <div className="flex flex-wrap justify-center gap-1.5 rounded-2xl border border-border/60 bg-surface px-2 py-1.5 shadow-lg">
              {tool === "shape" && (
                <>
                  {SHAPES.map(({ kind, label, icon: Icon }) => (
                    <button
                      key={kind}
                      type="button"
                      title={label}
                      aria-label={label}
                      aria-pressed={shapeKind === kind}
                      onClick={() => setShapeKind(kind)}
                      className={cn(
                        "h-7 w-7 inline-flex items-center justify-center rounded-full",
                        shapeKind === kind ? "bg-fg/15 ring-1 ring-fg/40 text-fg" : "text-muted hover:bg-surface-2 hover:text-fg"
                      )}
                    >
                      <Icon className="h-4 w-4" />
                    </button>
                  ))}
                  <span className="mx-1 h-6 w-px self-center bg-border/60" />
                </>
              )}
              {(tool === "hl" ? HL_COLORS : PEN_COLORS).map((c) => (
                <button
                  key={c}
                  type="button"
                  aria-label={`Color ${c}`}
                  onClick={() => pickColor(c)}
                  className={cn("h-6 w-6 rounded-full border-2 ring-1 ring-white/30", color === c ? "border-fg" : "border-transparent")}
                  style={{ background: c }}
                />
              ))}
              <CustomColor
                value={color}
                active={!(tool === "hl" ? HL_COLORS : PEN_COLORS).includes(color)}
                onChange={pickColor}
              />
              {(tool === "pen" || tool === "hl" || tool === "shape") && (
                <>
                  <span className="mx-1 h-6 w-px self-center bg-border/60" />
                  {(tool === "hl" ? HL_SIZES : PEN_SIZES).map((w) => (
                    <button
                      key={w}
                      type="button"
                      title={`${tool === "hl" ? "Marker" : "Pen"} size ${w}`}
                      aria-label={`Size ${w}`}
                      onClick={() => (tool === "hl" ? setHlWidth(w) : setPenWidth(w))}
                      className={cn(
                        "h-7 w-7 inline-flex items-center justify-center rounded-full",
                        width === w ? "bg-fg/15 ring-1 ring-fg/40" : "hover:bg-surface-2"
                      )}
                    >
                      <span
                        className="block rounded-full"
                        style={{
                          background: color,
                          width: Math.min(20, Math.max(3, tool === "hl" ? w * 0.6 : w * 2)),
                          height: Math.min(20, Math.max(3, tool === "hl" ? w * 0.6 : w * 2)),
                          boxShadow: "0 0 0 1px rgb(128 128 128 / 0.35)",
                        }}
                      />
                    </button>
                  ))}
                </>
              )}
            </div>
          )}
          {paperMenu && (
            <div className="flex flex-wrap justify-center gap-1 rounded-2xl border border-border/60 bg-surface px-2 py-1.5 shadow-lg">
              {PAPER_KINDS.map((p) => (
                <button
                  key={p.kind}
                  type="button"
                  onClick={() => {
                    addPage(p.kind);
                    setPaperMenu(false);
                  }}
                  className="flex flex-col items-center gap-1 rounded-lg px-2 py-1 text-[11px] text-muted hover:bg-surface-2 hover:text-fg"
                >
                  <PaperThumb kind={p.kind} />
                  {p.label}
                </button>
              ))}
            </div>
          )}
          <div className="flex items-center gap-0.5 overflow-x-auto rounded-full border border-border/60 bg-surface px-1.5 py-1 shadow-lg">
            <ToolButton label="Select text" active={tool === "select"} onClick={() => setTool("select")} icon={TextCursor} />
            <ToolButton label="Pen" active={tool === "pen"} onClick={() => setTool("pen")} icon={PenLine} />
            <ToolButton label="Highlighter" active={tool === "hl"} onClick={() => setTool("hl")} icon={Highlighter} />
            <ToolButton label="Shapes: lines, arrows, boxes, circles (or hold the pen still at the end of a stroke)" active={tool === "shape"} onClick={() => setTool("shape")} icon={Shapes} />
            <ToolButton label="Eraser" active={tool === "eraser"} onClick={() => setTool("eraser")} icon={Eraser} />
            <ToolButton label="Lasso: circle notes to move, recolour or delete them" active={tool === "lasso"} onClick={() => setTool("lasso")} icon={LassoSelect} />
            <ToolButton label="Text box" active={tool === "text"} onClick={() => setTool("text")} icon={Type} />
            <ToolButton label="Insert image (or paste one)" onClick={() => fileInput.current?.click()} icon={ImagePlus} />
            <ToolButton label="Add a page after this one (pick the paper)" active={paperMenu} onClick={() => setPaperMenu((v) => !v)} icon={FilePlus2} />
            <span className="mx-1 h-5 w-px bg-border/60" />
            <ToolButton label="Manage pages" active={managing} onClick={() => setManaging((v) => !v)} icon={LayoutGrid} />
            <ToolButton label="Undo" onClick={undo} icon={Undo2} />
            <ToolButton label="Export PDF with notes" onClick={() => void exportPdf()} icon={Download} />
            <span
              title={saveState === "error" ? "Couldn't sync — retrying" : saveState === "saving" ? "Syncing…" : "Synced — shared with everyone who has this file"}
              className={cn(
                "mx-1.5 h-2 w-2 shrink-0 rounded-full",
                saveState === "saved" ? "bg-ok" : saveState === "saving" ? "bg-muted animate-pulse" : "bg-critical"
              )}
            />
          </div>
          <input
            ref={fileInput}
            type="file"
            accept="image/*"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = "";
              if (f) void insertImage(f);
            }}
          />
        </div>
      )}
    </div>
  );
}

function ToolButton({
  label,
  icon: Icon,
  active,
  onClick,
}: {
  label: string;
  icon: React.ComponentType<{ className?: string }>;
  active?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      aria-pressed={active}
      onClick={onClick}
      className={cn(
        "h-9 w-9 shrink-0 inline-flex items-center justify-center rounded-full transition-colors",
        active ? "bg-fg text-bg" : "text-muted hover:text-fg hover:bg-surface-2"
      )}
    >
      <Icon className="h-4 w-4" />
    </button>
  );
}

/** Page overview (like GoodNotes "manage pages"): reorder by dragging or with the arrows, delete, insert, jump. */
function PageManager({
  doc,
  size,
  layout,
  notes,
  current,
  onMove,
  onRemove,
  onAdd,
  onGo,
  onClose,
}: {
  doc: PDFDocumentProxy;
  size: { w: number; h: number };
  layout: string[];
  notes: Notes;
  current: string;
  onMove: (slot: string, to: number) => void;
  onRemove: (slot: string) => void;
  onAdd: (kind: PaperKind, after: string) => void;
  onGo: (slot: string) => void;
  onClose: () => void;
}) {
  const [dragging, setDragging] = useState<string | null>(null);
  const [over, setOver] = useState<number | null>(null);
  const [addAfter, setAddAfter] = useState<string | null>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);
  return (
    <div className="absolute inset-0 z-20 flex flex-col bg-bg/95 backdrop-blur-sm" onPointerDown={(e) => e.stopPropagation()}>
      <div className="flex items-center justify-between border-b border-border/60 px-4 py-2">
        <span className="text-sm font-medium">Pages ({layout.length})</span>
        <button type="button" onClick={onClose} className="rounded-full px-3 py-1 text-sm hover:bg-surface-2">
          Done
        </button>
      </div>
      <div className="grid flex-1 content-start gap-4 overflow-auto p-4" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(9.5rem, 1fr))" }}>
        {layout.map((slot, i) => (
          <div
            key={slot}
            draggable
            onDragStart={() => setDragging(slot)}
            onDragEnd={() => {
              setDragging(null);
              setOver(null);
            }}
            onDragOver={(e) => {
              if (!dragging) return;
              e.preventDefault();
              setOver(i);
            }}
            onDrop={(e) => {
              e.preventDefault();
              if (dragging && dragging !== slot) onMove(dragging, i);
              setDragging(null);
              setOver(null);
            }}
            className={cn("group relative flex flex-col items-center gap-1", dragging === slot && "opacity-40")}
          >
            {over === i && dragging !== slot && <span className="absolute -left-2.5 top-0 h-full w-1 rounded bg-info" />}
            <button
              type="button"
              onClick={() => onGo(slot)}
              className={cn("rounded-sm", slot === current && "ring-2 ring-info ring-offset-2 ring-offset-bg")}
              title="Go to this page"
            >
              <PageThumb doc={doc} slot={slot} size={size} notes={notes.pages[slot]} />
            </button>
            <div className="flex w-full items-center justify-between text-xs text-muted">
              <button type="button" title="Move earlier" disabled={i === 0} onClick={() => onMove(slot, i - 1)} className="rounded-full p-1 hover:bg-surface-2 disabled:opacity-30">
                <ChevronLeft className="h-4 w-4" />
              </button>
              <span className="tabular-nums">{i + 1}</span>
              <button type="button" title="Move later" disabled={i === layout.length - 1} onClick={() => onMove(slot, i + 1)} className="rounded-full p-1 hover:bg-surface-2 disabled:opacity-30">
                <ChevronRight className="h-4 w-4" />
              </button>
            </div>
            <div className="absolute right-1 top-1 flex gap-1 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100">
              <button
                type="button"
                title="Insert a page after this one"
                aria-label="Insert page after"
                onClick={() => setAddAfter(addAfter === slot ? null : slot)}
                className="h-7 w-7 inline-flex items-center justify-center rounded-full bg-surface shadow ring-1 ring-border/60 hover:bg-surface-2"
              >
                <Plus className="h-4 w-4" />
              </button>
              <button
                type="button"
                title="Delete this page"
                aria-label="Delete page"
                disabled={layout.length <= 1}
                onClick={() => {
                  if (!pageNumber(slot) || window.confirm("Remove this page from the document? The original file is not changed.")) onRemove(slot);
                }}
                className="h-7 w-7 inline-flex items-center justify-center rounded-full bg-surface text-critical shadow ring-1 ring-border/60 hover:bg-surface-2 disabled:opacity-30"
              >
                <Trash2 className="h-4 w-4" />
              </button>
            </div>
            {addAfter === slot && (
              <div className="absolute left-0 right-0 top-9 z-10 flex flex-wrap justify-center gap-1 rounded-xl border border-border/60 bg-surface p-1.5 shadow-lg">
                {PAPER_KINDS.map((p) => (
                  <button
                    key={p.kind}
                    type="button"
                    onClick={() => {
                      onAdd(p.kind, slot);
                      setAddAfter(null);
                    }}
                    className="flex flex-col items-center gap-0.5 rounded-lg px-1.5 py-1 text-[10px] text-muted hover:bg-surface-2 hover:text-fg"
                  >
                    <PaperThumb kind={p.kind} />
                    {p.label}
                  </button>
                ))}
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

/** One page's thumbnail: the PDF page (or its paper) with the notes drawn on top. */
function PageThumb({ doc, slot, size, notes }: { doc: PDFDocumentProxy; slot: string; size: { w: number; h: number }; notes?: PageNotes }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const n = pageNumber(slot);
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const canvas = ref.current;
      if (!canvas) return;
      let [w, h] = [size.w, size.h];
      let page: Awaited<ReturnType<PDFDocumentProxy["getPage"]>> | undefined;
      if (n) {
        page = await doc.getPage(n);
        const v1 = page.getViewport({ scale: 1 });
        [w, h] = [v1.width, v1.height];
      }
      const k = (152 * Math.min(2, window.devicePixelRatio || 1)) / w;
      const off = document.createElement("canvas");
      off.width = Math.round(w * k);
      off.height = Math.round(h * k);
      const g = off.getContext("2d")!;
      g.fillStyle = "#fff";
      g.fillRect(0, 0, off.width, off.height);
      if (page) await page.render({ canvas: off, viewport: page.getViewport({ scale: k }) }).promise;
      g.setTransform(k, 0, 0, k, 0, 0);
      if (!n) drawPaper(g, paperOf(slot), w, h);
      await drawNotes(g, notes);
      if (cancelled) return;
      canvas.width = off.width;
      canvas.height = off.height;
      canvas.getContext("2d")!.drawImage(off, 0, 0);
    })().catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [doc, slot, n, size.w, size.h, notes]);
  return <canvas ref={ref} className="block w-[9.5rem] max-w-full bg-white shadow ring-1 ring-black/10" style={{ aspectRatio: `${size.w} / ${size.h}` }} />;
}

/** Tiny preview of a paper template for the page-type picker. */
function PaperThumb({ kind }: { kind: PaperKind }) {
  const [w, h] = [595, 842];
  return (
    <svg viewBox={`0 0 ${w} ${h}`} className="h-12 w-9 rounded-sm bg-white shadow ring-1 ring-black/10">
      {paperLayers(kind, w, h).map((l, i) => (
        <path key={i} d={layerPath(l)} stroke={l.color} strokeWidth={l.width * 3} strokeLinecap={l.round ? "round" : "butt"} fill="none" />
      ))}
    </svg>
  );
}

type Corner = "nw" | "ne" | "sw" | "se";
type Drag = { i: number; mode: "move" | Corner; x0: number; y0: number; dx: number; dy: number };

/** Re-render a page only when what it shows changes, not on every scroll or sync
 *  of another page. The callbacks are left out: they only close over `slot` and
 *  stable functions. */
const MemoPdfPage = memo(PdfPage, (a, b) =>
  (["pdfjs", "doc", "slot", "scale", "size", "notes", "tool", "color", "width", "shape", "eraseWhole", "active"] as const).every((k) => a[k] === b[k]) &&
  !a.onRemove === !b.onRemove
);

/** One page: canvas + text layer (original pages) or blank paper, plus the notes overlay. */
function PdfPage({
  pdfjs,
  doc,
  slot,
  scale,
  size,
  notes,
  tool,
  color,
  width: penW,
  shape,
  eraseWhole,
  scroller,
  onChange,
  onRemove,
  active,
  setActive,
  onDropImage,
  focusedRef,
}: {
  pdfjs: PdfJs;
  doc: PDFDocumentProxy;
  slot: string;
  scale: number;
  size: { w: number; h: number };
  notes?: PageNotes;
  tool: Tool;
  color: string;
  /** Pen/marker width, or the eraser's radius while erasing. */
  width: number;
  shape: ShapeKind;
  eraseWhole: boolean;
  scroller: React.RefObject<HTMLDivElement | null>;
  onChange: (fn: (p: PageNotes) => PageNotes, mergeUndo?: boolean) => void;
  onRemove?: () => void;
  active: Active;
  setActive: (i: number | null, editing?: boolean) => void;
  onDropImage: (file: File, at: [number, number]) => void;
  /** False while another open file is the one being worked in (side by side). */
  focusedRef: React.RefObject<boolean>;
}) {
  const n = pageNumber(slot);
  const ref = useRef<HTMLDivElement>(null);
  const canvasHolder = useRef<HTMLDivElement>(null);
  const textRef = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const [visible, setVisible] = useState(false);
  // Pages resize instantly while zooming (CSS); the sharp re-render waits until zooming pauses.
  const [renderScale, setRenderScale] = useState(scale);
  useEffect(() => {
    const t = setTimeout(() => setRenderScale(scale), 200);
    return () => clearTimeout(t);
  }, [scale]);
  const [pageSize, setPageSize] = useState(size);
  const liveRef = useRef<HTMLCanvasElement>(null);
  const stroke = useRef<LiveStroke | null>(null); // the one being written
  const [drag, setDrag] = useState<Drag | null>(null);
  const [boxDraft, setBoxDraft] = useState<number[] | null>(null); // text box being dragged out
  const erasing = useRef<{ id: number; last: number[]; erased: boolean } | null>(null);
  const [eraserAt, setEraserAt] = useState<number[] | null>(null); // the eraser's ring while rubbing
  const hold = useRef<{ x: number; y: number; timer: ReturnType<typeof setTimeout> } | null>(null);
  // Lasso: the loop being drawn, the selected strokes/items (by identity, so an
  // undo that swaps them out simply empties the selection), and a pending move.
  const [lasso, setLasso] = useState<number[] | null>(null);
  const [picked, setPicked] = useState<Set<Stroke | Item>>(new Set());
  const [moveSel, setMoveSel] = useState<{ x0: number; y0: number; dx: number; dy: number } | null>(null);
  const selStrokes = tool === "lasso" ? (notes?.strokes ?? []).filter((x) => picked.has(x)) : [];
  const selItems = tool === "lasso" ? (notes?.items ?? []).filter((x) => picked.has(x)) : [];
  const hasSel = selStrokes.length + selItems.length > 0;
  const selBox = hasSel ? boundsOf(selStrokes, selItems) : null;
  // The lasso loop's bounding box: what a screenshot captures (even if no notes were picked).
  const [loopBox, setLoopBox] = useState<Box | null>(null);
  const area = tool === "lasso" ? (loopBox ?? selBox) : null;

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    // Pages far out of view give their canvases back (see MAX_CANVAS_PIXELS).
    const io = new IntersectionObserver((es) => setVisible(es[es.length - 1].isIntersecting), {
      root: scroller.current,
      rootMargin: "1200px 0px",
    });
    io.observe(el);
    return () => io.disconnect();
  }, [scroller]);

  useEffect(() => {
    if (visible) return;
    freeCanvases(canvasHolder.current);
    canvasHolder.current?.replaceChildren();
    if (liveRef.current && !stroke.current) liveRef.current.width = liveRef.current.height = 0;
  }, [visible]);

  useEffect(() => {
    if (!visible || !n) return;
    let cancelled = false;
    let task: ReturnType<Awaited<ReturnType<PDFDocumentProxy["getPage"]>>["render"]> | undefined;
    (async () => {
      const page = await doc.getPage(n);
      const vp1 = page.getViewport({ scale: 1 });
      if (cancelled) return;
      setPageSize({ w: vp1.width, h: vp1.height });
      const viewport = page.getViewport({ scale: renderScale });
      const dpr = Math.min(window.devicePixelRatio || 1, Math.sqrt(MAX_CANVAS_PIXELS / (viewport.width * viewport.height)));
      // Render off-screen, then swap in: no white flash while re-rendering at a new zoom.
      const canvas = document.createElement("canvas");
      canvas.width = Math.floor(viewport.width * dpr);
      canvas.height = Math.floor(viewport.height * dpr);
      canvas.style.width = "100%";
      canvas.style.height = "100%";
      task = page.render({ canvas, viewport, transform: dpr === 1 ? undefined : [dpr, 0, 0, dpr, 0, 0] });
      await task.promise;
      if (cancelled || !textRef.current || !canvasHolder.current) return;
      freeCanvases(canvasHolder.current);
      canvasHolder.current.replaceChildren(canvas);
      textRef.current.replaceChildren();
      await new pdfjs.TextLayer({ textContentSource: page.streamTextContent(), container: textRef.current, viewport }).render();
    })().catch(() => {}); // cancelled renders reject; nothing to do
    return () => {
      cancelled = true;
      task?.cancel();
    };
  }, [visible, n, doc, pdfjs, renderScale]);

  const toPt = (e: React.PointerEvent | PointerEvent) => {
    const r = svgRef.current!.getBoundingClientRect();
    return [round((e.clientX - r.left) / scale), round((e.clientY - r.top) / scale)];
  };

  function eraseAt([x0, y0]: number[], [x1, y1]: number[]) {
    // A quick swipe leaves gaps between events: test points all along the way.
    const radius = penW;
    const steps = Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0) / (radius / 2)));
    const probes = Array.from({ length: steps + 1 }, (_, i) => [x0 + ((x1 - x0) * i) / steps, y0 + ((y1 - y0) * i) / steps]);
    const r2 = radius * radius;
    // Distance to each segment, not just the sampled points: fast strokes are sparse.
    const touches = (s: Stroke, [x, y]: number[]) => {
      const reach = r2 + (s.w / 2) ** 2;
      for (let i = 0; i < s.pts.length - 1; i += 2) {
        const [ax, ay] = [s.pts[i], s.pts[i + 1]];
        const [bx, by] = i + 3 < s.pts.length ? [s.pts[i + 2], s.pts[i + 3]] : [ax, ay];
        const len2 = (bx - ax) ** 2 + (by - ay) ** 2;
        const t = len2 ? Math.max(0, Math.min(1, ((x - ax) * (bx - ax) + (y - ay) * (by - ay)) / len2)) : 0;
        if ((ax + t * (bx - ax) - x) ** 2 + (ay + t * (by - ay) - y) ** 2 <= reach) return true;
      }
      return false;
    };
    const hitStroke = (s: Stroke) => probes.some((p) => touches(s, p));
    // Ink only: rubbing out writing on a pasted image must not delete the image.
    // Images and text boxes are removed by selecting them (Delete key / trash button).
    if (notes?.strokes?.some(hitStroke)) {
      // One swipe = one undo step. Partial: the rest of a line stays, in pieces.
      onChange(
        (p) => ({
          ...p,
          strokes: eraseWhole
            ? (p.strokes ?? []).filter((s) => !hitStroke(s))
            : (p.strokes ?? []).flatMap((s) => (hitStroke(s) ? cutStroke(s, probes, radius) : [s])),
        }),
        erasing.current?.erased
      );
      if (erasing.current) erasing.current.erased = true;
    }
  }

  function onPointerDown(e: React.PointerEvent<SVGSVGElement>) {
    if (e.pointerType === "pen") {
      notePencil();
      penTouched();
      cancelPan(true); // the hand that landed just before the tip was not scrolling
      if (stroke.current?.touch) dropStroke(); // …nor drawing
    } else if (e.pointerType === "touch") {
      if (penActive()) return; // palm
      if (pencilOnly()) {
        // Apple Pencil draws; a finger scrolls (two fingers still pinch-zoom).
        if (!panActive() && scroller.current) {
          capture(e);
          startPan(scroller.current, e.pointerId, e.clientX, e.clientY);
        }
        return;
      }
    } else if (e.button !== 0) return;
    stopGlide();
    window.getSelection()?.removeAllRanges();
    const pt = toPt(e);
    if (tool === "lasso") {
      capture(e);
      const b = selBox;
      if (b && pt[0] >= b.x - 6 && pt[0] <= b.x + b.w + 6 && pt[1] >= b.y - 6 && pt[1] <= b.y + b.h + 6) {
        setMoveSel({ x0: pt[0], y0: pt[1], dx: 0, dy: 0 }); // drag the selection
      } else {
        setPicked(new Set());
        setLoopBox(null);
        setLasso(pt);
      }
    } else if (tool === "pen" || tool === "hl") {
      if (stroke.current) {
        if (e.pointerType === "touch") return; // a second finger
        finishStroke(); // its pointerup never arrived
      }
      capture(e);
      const live: LiveStroke = { id: e.pointerId, touch: e.pointerType === "touch", hl: tool === "hl", c: color, w: penW, pts: pt, drawn: 0 };
      stroke.current = live;
      if (liveRef.current) {
        prepareLive(liveRef.current, w, h, scale, live);
        paintLive(liveRef.current, live);
      }
      armHold(pt[0], pt[1]);
    } else if (tool === "shape") {
      if (stroke.current) {
        if (e.pointerType === "touch") return;
        finishStroke();
      }
      capture(e);
      const live: LiveStroke = {
        id: e.pointerId,
        touch: e.pointerType === "touch",
        hl: false,
        c: color,
        w: penW,
        pts: pt,
        drawn: 0,
        sh: true,
        kind: shape,
        from: [pt[0], pt[1]],
      };
      stroke.current = live;
      if (liveRef.current) prepareLive(liveRef.current, w, h, scale, live);
    } else if (tool === "eraser") {
      capture(e);
      erasing.current = { id: e.pointerId, last: pt, erased: false };
      setEraserAt(pt);
      eraseAt(pt, pt);
    } else if (tool === "text") {
      // Drag out a text box (or click for a default-sized one); typing starts right away.
      capture(e);
      setActive(null);
      setBoxDraft([pt[0], pt[1], pt[0], pt[1]]);
    }
  }
  function extendStroke(e: React.PointerEvent<SVGSVGElement>) {
    const live = stroke.current!;
    if (live.locked) return;
    if (live.kind && live.from) {
      // A shape follows the pen from where it started (Shift: square, circle, 45°).
      const [x, y] = toPt(e);
      live.pts = shapePts(live.kind, live.from[0], live.from[1], x, y, live.w, e.shiftKey);
      if (liveRef.current) paintLive(liveRef.current, live);
      return;
    }
    const r = svgRef.current!.getBoundingClientRect();
    const evs = e.nativeEvent.getCoalescedEvents?.() ?? [];
    let added = false;
    for (const ev of evs.length ? evs : [e.nativeEvent]) {
      // Samples closer than half a screen pixel add weight, not detail.
      added = addPoint(live.pts, round((ev.clientX - r.left) / scale), round((ev.clientY - r.top) / scale), 0.5 / scale) || added;
    }
    if (added && liveRef.current) paintLive(liveRef.current, live);
    if (added) armHold(live.pts[live.pts.length - 2], live.pts[live.pts.length - 1]);
  }
  // Holding the pen still at the end of a stroke turns it into a clean line or shape
  // (a line keeps following the pen until it's lifted).
  function armHold(x: number, y: number) {
    const hd = hold.current;
    if (hd && Math.hypot(x - hd.x, y - hd.y) < 3 / scale) return; // still holding
    if (hd) clearTimeout(hd.timer);
    hold.current = { x, y, timer: setTimeout(snapStroke, HOLD_MS) };
  }
  function disarmHold() {
    if (hold.current) clearTimeout(hold.current.timer);
    hold.current = null;
  }
  function snapStroke() {
    hold.current = null;
    const live = stroke.current;
    if (!live || live.sh) return;
    const got = recognizeShape(live.pts);
    if (!got) return;
    live.pts = got.pts;
    live.sh = true;
    if (got.kind === "line") {
      live.kind = "line";
      live.from = [got.pts[0], got.pts[1]];
    } else live.locked = true;
    if (liveRef.current) {
      prepareLive(liveRef.current, w, h, scale, live);
      paintLive(liveRef.current, live);
    }
  }
  useEffect(() => disarmHold, []);
  function onPointerMove(e: React.PointerEvent<SVGSVGElement>) {
    if (e.pointerType === "pen" && e.buttons) penTouched();
    if (panning(e.pointerId)) return movePan(e.pointerId, e.clientX, e.clientY);
    if (stroke.current) {
      if (e.pointerId === stroke.current.id) extendStroke(e);
      return;
    }
    if (e.pointerType === "touch" && (pencilOnly() || penActive())) return;
    if (boxDraft) {
      const [x, y] = toPt(e);
      setBoxDraft([boxDraft[0], boxDraft[1], x, y]);
    } else if (lasso) {
      const pt = toPt(e);
      setLasso((l) => (l ? [...l, ...pt] : l));
    } else if (moveSel) {
      const [x, y] = toPt(e);
      setMoveSel({ ...moveSel, dx: x - moveSel.x0, dy: y - moveSel.y0 });
    } else if (erasing.current?.id === e.pointerId) {
      const pt = toPt(e);
      eraseAt(erasing.current.last, pt);
      erasing.current.last = pt;
      setEraserAt(pt);
    }
  }
  function dropStroke() {
    disarmHold();
    stroke.current = null;
    clearLive(liveRef.current);
  }
  function finishStroke() {
    const live = stroke.current;
    if (!live) return;
    disarmHold();
    // The shape tool, tapped without dragging: nothing to keep.
    if (live.kind && !live.drawn) return dropStroke();
    stroke.current = null;
    const done: Stroke = { c: live.c, w: live.w, pts: live.pts };
    if (live.hl) done.hl = true;
    if (live.sh) done.sh = true;
    onChange((p) => ({ ...p, strokes: [...(p.strokes ?? []), done] }));
  }
  // The live canvas is wiped in the same frame the saved stroke appears.
  useLayoutEffect(() => {
    if (!stroke.current) clearLive(liveRef.current);
  }, [notes?.strokes]);

  function onPointerUp(e: React.PointerEvent<SVGSVGElement>) {
    if (e.pointerType === "pen") penTouched();
    if (panning(e.pointerId)) return endPan(e.pointerId);
    if (stroke.current) {
      if (e.pointerId === stroke.current.id) finishStroke();
      return;
    }
    if (e.pointerType === "touch" && (pencilOnly() || penActive())) return;
    if (erasing.current?.id === e.pointerId) {
      erasing.current = null;
      setEraserAt(null);
    }
    if (boxDraft) {
      const [x0, y0, x1, y1] = boxDraft;
      setBoxDraft(null);
      const dragged = Math.abs(x1 - x0) > 12;
      const box = dragged
        ? { x: Math.min(x0, x1), y: Math.min(y0, y1), w: Math.abs(x1 - x0), h: Math.max(Math.abs(y1 - y0), 20) }
        : { x: x0, y: y0, w: Math.min(220, w - x0 - 8), h: 22 };
      const i = notes?.items?.length ?? 0;
      onChange((p) => ({ ...p, items: [...(p.items ?? []), { t: "text", text: "", ...mapRound(box), size: 14, c: color }] }));
      setActive(i, true);
      return;
    }
    if (lasso) {
      // A stroke is picked when most of it is inside the loop; an item when its centre is.
      const inside = (x: number, y: number) => pointInPolygon(x, y, lasso);
      const next = new Set<Stroke | Item>();
      for (const st of notes?.strokes ?? []) {
        let hits = 0;
        for (let i = 0; i < st.pts.length - 1; i += 2) if (inside(st.pts[i], st.pts[i + 1])) hits++;
        if (hits * 2 >= st.pts.length / 2) next.add(st);
      }
      for (const it of notes?.items ?? []) {
        const b = itemBox(it);
        if (inside(b.x + b.w / 2, b.y + b.h / 2)) next.add(it);
      }
      setPicked(next);
      setLasso(null);
      const loop = boundsOf([{ c: "", w: 0, pts: lasso }], []);
      setLoopBox(loop.w > 4 && loop.h > 4 ? loop : null); // a tap isn't an area
      return;
    }
    if (moveSel) {
      const { dx, dy } = moveSel;
      setMoveSel(null);
      setLoopBox(null); // the notes moved away from the loop; screenshots follow them
      if (Math.abs(dx) + Math.abs(dy) >= 1) editSelection((st) => ({ ...st, pts: st.pts.map((v, i) => round(v + (i % 2 ? dy : dx))) }), (it) => ({ ...it, x: round(it.x + dx), y: round(it.y + dy) }));
      return;
    }
  }

  // iPadOS: without this Scribble can swallow quick Pencil strokes, and a double
  // tap or long press brings up text selection. Must be a non-passive listener.
  const inking = tool === "pen" || tool === "hl" || tool === "shape" || tool === "eraser" || tool === "lasso";
  useEffect(() => {
    const svg = svgRef.current;
    if (!svg || !inking) return;
    const block = (e: TouchEvent) => e.cancelable && e.preventDefault();
    svg.addEventListener("touchstart", block, { passive: false });
    svg.addEventListener("touchmove", block, { passive: false });
    return () => {
      svg.removeEventListener("touchstart", block);
      svg.removeEventListener("touchmove", block);
    };
  }, [inking]);

  /** Replace the selected strokes/items (move, recolour) and keep them selected; null deletes. */
  function editSelection(fs: (s: Stroke) => Stroke | null, fi: (it: Item) => Item | null) {
    const next = new Set<Stroke | Item>();
    const keep = <T extends Stroke | Item>(x: T, f: (x: T) => T | null): T[] => {
      if (!picked.has(x)) return [x];
      const y = f(x);
      if (y) next.add(y);
      return y ? [y] : [];
    };
    const strokes = (notes?.strokes ?? []).flatMap((x) => keep(x, fs));
    const items = (notes?.items ?? []).flatMap((x) => keep(x, fi));
    onChange((p) => ({ ...p, strokes, items }));
    setPicked(next);
  }
  const deleteSelection = () => editSelection(() => null, () => null);

  const deleteSelectionRef = useRef(deleteSelection);
  useEffect(() => {
    deleteSelectionRef.current = deleteSelection;
  });

  // Backspace/Delete removes the selection, Escape clears it (and the screenshot area).
  const hasArea = !!area;
  useEffect(() => {
    if (!hasSel && !hasArea) return;
    const onKey = (e: KeyboardEvent) => {
      if (!focusedRef.current || (e.target as HTMLElement)?.closest?.("input, textarea, [contenteditable]")) return;
      if ((e.key === "Backspace" || e.key === "Delete") && hasSel) {
        e.preventDefault();
        deleteSelectionRef.current();
      } else if (e.key === "Escape") {
        e.stopPropagation(); // don't close the viewer
        setPicked(new Set());
        setLoopBox(null);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [hasSel, hasArea]);

  /** Render `r` (points) to a PNG: the PDF page re-rendered sharp at ~216 dpi, notes on top. */
  async function snapshot(r: Box): Promise<Blob> {
    const k = Math.min(3, Math.sqrt(MAX_CANVAS_PIXELS / Math.max(1, r.w * r.h)));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(r.w * k));
    canvas.height = Math.max(1, Math.round(r.h * k));
    const g = canvas.getContext("2d")!;
    g.fillStyle = "#fff";
    g.fillRect(0, 0, canvas.width, canvas.height);
    if (n) {
      const page = await doc.getPage(n);
      const viewport = page.getViewport({ scale: k, offsetX: -r.x * k, offsetY: -r.y * k });
      await page.render({ canvas, viewport }).promise;
    } else {
      g.setTransform(k, 0, 0, k, -r.x * k, -r.y * k);
      drawPaper(g, paperOf(slot), size.w, size.h);
    }
    g.setTransform(k, 0, 0, k, -r.x * k, -r.y * k); // draw notes in page points
    await drawNotes(g, notes);
    return new Promise((ok, fail) => canvas.toBlob((b) => (b ? ok(b) : fail(new Error("render failed"))), "image/png"));
  }
  function copyShot(r: Box) {
    const png = snapshot(r);
    // Pass the promise (not the blob) so the click still counts as the user's gesture.
    navigator.clipboard
      .write([new ClipboardItem({ "image/png": png })])
      .then(() => toast.success("Screenshot copied — paste it anywhere (⌘V)"))
      .catch(async () => {
        saveBlob(await png, `page-${n ?? "blank"}.png`); // no clipboard access: download instead
        toast.message("Couldn't copy — saved the screenshot instead");
      });
  }
  async function saveShot(r: Box) {
    saveBlob(await snapshot(r), `page-${n ?? "blank"}.png`);
  }

  // Select, move and resize images and text boxes (select + text tools).
  function itemDown(e: React.PointerEvent, i: number, mode: Drag["mode"]) {
    e.stopPropagation();
    const it = notes?.items?.[i];
    if (active?.editing && active.i === i) return; // clicks inside the textarea are for the cursor
    if (mode === "move" && it?.t === "text" && (tool === "text" || active?.i === i)) {
      setActive(i, true); // text tool, or a second click: start typing
      return;
    }
    setActive(i);
    (e.target as Element).setPointerCapture(e.pointerId);
    const [x0, y0] = toPt(e);
    setDrag({ i, mode, x0, y0, dx: 0, dy: 0 });
  }
  function itemMove(e: React.PointerEvent) {
    if (!drag) return;
    const [x, y] = toPt(e);
    setDrag({ ...drag, dx: x - drag.x0, dy: y - drag.y0 });
  }
  function itemUp() {
    if (!drag) return;
    const d = drag;
    setDrag(null);
    if (Math.abs(d.dx) + Math.abs(d.dy) < 1) return;
    onChange((p) => ({ ...p, items: (p.items ?? []).map((it, i) => (i === d.i ? applyDrag(it, d) : it)) }));
  }
  /** Save what was typed; an empty box disappears. Grows the box to fit the text. */
  function commitText(i: number, text: string, contentHeight: number) {
    setActive(i);
    onChange((p) => ({
      ...p,
      items: (p.items ?? []).flatMap((it, j) => {
        if (j !== i || it.t !== "text") return [it];
        return text.trim() ? [{ ...it, text, h: round(Math.max(it.h ?? 0, contentHeight)) }] : [];
      }),
    }));
    if (!text.trim()) setActive(null);
  }
  function setItem(i: number, fn: (it: Item) => Item | null) {
    onChange((p) => ({ ...p, items: (p.items ?? []).flatMap((it, j) => (j !== i ? [it] : (fn(it) ?? []))) }));
  }

  const drawing = tool !== "select";
  const itemsInteractive = tool === "select" || tool === "text";
  const w = n ? pageSize.w : size.w;
  const h = n ? pageSize.h : size.h;

  return (
    <div
      ref={ref}
      data-slot={slot}
      data-pdf-page={n ?? undefined}
      className="pdf-page group"
      style={{ width: w * scale, height: h * scale, "--total-scale-factor": scale } as React.CSSProperties}
      onPointerDown={() => active && !active.editing && setActive(null)} // items stop propagation
      onDragOver={(e) => e.dataTransfer.types.includes("Files") && e.preventDefault()}
      onDrop={(e) => {
        const file = Array.from(e.dataTransfer.files).find((f) => f.type.startsWith("image/"));
        if (!file) return;
        e.preventDefault();
        const r = e.currentTarget.getBoundingClientRect();
        onDropImage(file, [(e.clientX - r.left) / scale, (e.clientY - r.top) / scale]);
      }}
    >
      {n && visible && (
        <>
          <div ref={canvasHolder} data-pdf-canvas className="absolute inset-0" />
          <div ref={textRef} className="textLayer" />
        </>
      )}
      {!n && paperOf(slot) !== "blank" && (
        <svg viewBox={`0 0 ${w} ${h}`} className="absolute inset-0 h-full w-full pointer-events-none" aria-hidden>
          {paperLayers(paperOf(slot), w, h).map((l, i) => (
            <path key={i} d={layerPath(l)} stroke={l.color} strokeWidth={l.width} strokeLinecap={l.round ? "round" : "butt"} fill="none" />
          ))}
        </svg>
      )}
      <svg
        ref={svgRef}
        viewBox={`0 0 ${w} ${h}`}
        className="absolute inset-0 h-full w-full select-none"
        style={{
          zIndex: 2,
          pointerEvents: drawing ? "auto" : "none",
          touchAction: drawing ? "none" : "auto",
          cursor: tool === "eraser" ? "cell" : tool === "text" ? "text" : moveSel ? "grabbing" : drawing ? "crosshair" : undefined,
        }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
      >
        {/* Images and text boxes first, ink on top: writing on a pasted image must
            stay visible. Strokes inherit pointer-events: none outside drawing tools,
            so they never block clicking an item underneath. */}
        {(notes?.items ?? []).map((raw, i) => (
          <ItemView
            key={i}
            it={drag?.i === i ? applyDrag(raw, drag) : raw}
            scale={scale}
            interactive={itemsInteractive}
            selected={itemsInteractive && active?.i === i}
            editing={itemsInteractive && active?.i === i && !!active?.editing}
            shift={moveSel && picked.has(raw) ? `translate(${moveSel.dx} ${moveSel.dy})` : undefined}
            onDown={(e, mode) => itemDown(e, i, mode)}
            onMove={itemMove}
            onUp={itemUp}
            onCommit={(text, height) => commitText(i, text, height)}
          />
        ))}
        {(notes?.strokes ?? []).map((s, i) => (
          <g key={s.id ?? i} transform={moveSel && picked.has(s) ? `translate(${moveSel.dx} ${moveSel.dy})` : undefined}>
            <StrokePath s={s} />
          </g>
        ))}
        {boxDraft && (
          <rect
            x={Math.min(boxDraft[0], boxDraft[2])}
            y={Math.min(boxDraft[1], boxDraft[3])}
            width={Math.abs(boxDraft[2] - boxDraft[0])}
            height={Math.abs(boxDraft[3] - boxDraft[1])}
            fill="rgb(37 99 235 / 0.05)"
            stroke="#2563eb"
            strokeWidth={1 / scale}
            strokeDasharray={`${4 / scale} ${3 / scale}`}
          />
        )}
        {eraserAt && (
          <circle cx={eraserAt[0]} cy={eraserAt[1]} r={penW} fill="rgb(128 128 128 / 0.12)" stroke="#6b7280" strokeWidth={1 / scale} pointerEvents="none" />
        )}
        {lasso && (
          <polygon points={lasso.join(" ")} fill="rgb(37 99 235 / 0.06)" stroke="#2563eb" strokeWidth={1 / scale} strokeDasharray={`${4 / scale} ${3 / scale}`} />
        )}
        {area && !selBox && (
          <rect x={area.x} y={area.y} width={area.w} height={area.h} fill="rgb(37 99 235 / 0.04)" stroke="#2563eb" strokeWidth={1.2 / scale} strokeDasharray={`${5 / scale} ${4 / scale}`} />
        )}
        {selBox && (
          <rect
            x={selBox.x - 4 + (moveSel?.dx ?? 0)}
            y={selBox.y - 4 + (moveSel?.dy ?? 0)}
            width={selBox.w + 8}
            height={selBox.h + 8}
            fill="rgb(37 99 235 / 0.04)"
            stroke="#2563eb"
            strokeWidth={1.2 / scale}
            strokeDasharray={`${5 / scale} ${4 / scale}`}
            style={{ cursor: "grab" }}
          />
        )}
      </svg>
      {/* The stroke being written (lib/ink.ts paints it directly). */}
      <canvas ref={liveRef} width={0} height={0} aria-hidden className="absolute inset-0 h-full w-full pointer-events-none" style={{ zIndex: 3 }} />
      {area && !moveSel && (
        // Actions for the lasso: screenshot the area; for picked notes also recolour / delete.
        <div
          className="absolute z-10 flex flex-wrap items-center gap-1 rounded-2xl border border-border/60 bg-surface px-1.5 py-1 shadow-lg max-w-[19rem]"
          style={{ left: Math.min(area.x, selBox?.x ?? area.x) * scale, top: Math.max(0, (Math.min(area.y, selBox?.y ?? area.y) - 4) * scale - 44) }}
          onPointerDown={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            title="Copy screenshot of this area"
            aria-label="Copy screenshot"
            onClick={() => copyShot(area)}
            className="h-7 w-7 inline-flex items-center justify-center rounded-full hover:bg-surface-2"
          >
            <Camera className="h-4 w-4" />
          </button>
          <button
            type="button"
            title="Save screenshot as PNG"
            aria-label="Save screenshot"
            onClick={() => void saveShot(area)}
            className="h-7 w-7 inline-flex items-center justify-center rounded-full hover:bg-surface-2"
          >
            <ImageDown className="h-4 w-4" />
          </button>
          {selBox && <span className="mx-0.5 h-5 w-px bg-border/60" />}
          {selBox && PEN_COLORS.map((c) => (
            <button
              key={c}
              type="button"
              aria-label={`Recolour ${c}`}
              onClick={() => editSelection((st) => (st.hl ? st : { ...st, c }), (it) => (it.t === "text" ? { ...it, c } : it))}
              className="h-5 w-5 rounded-full ring-1 ring-white/30"
              style={{ background: c }}
            />
          ))}
          {selBox && (
            <>
              <CustomColor
                small
                value="#000000"
                onChange={(c) => editSelection((st) => (st.hl ? st : { ...st, c }), (it) => (it.t === "text" ? { ...it, c } : it))}
              />
              <button
                type="button"
                title="Delete (⌫)"
                aria-label="Delete selection"
                onClick={deleteSelection}
                className="h-7 w-7 inline-flex items-center justify-center rounded-full text-critical hover:bg-surface-2"
              >
                <Trash2 className="h-4 w-4" />
              </button>
            </>
          )}
        </div>
      )}
      {itemsInteractive && active && !drag && notes?.items?.[active.i] && (() => {
        const it = notes.items[active.i];
        const b = itemBox(it);
        return (
          <div
            className="absolute z-10 flex items-center gap-0.5 rounded-full border border-border/60 bg-surface px-1 py-0.5 shadow-lg text-xs"
            style={{ left: b.x * scale, top: Math.max(0, b.y * scale - 40) }}
            onPointerDown={(e) => e.stopPropagation()}
            onMouseDown={(e) => e.preventDefault()} // keep typing focus in the box
          >
            {it.t === "text" && (
              <>
                <button type="button" title="Smaller text" onClick={() => setItem(active.i, (x) => (x.t === "text" ? { ...x, size: Math.max(6, x.size - 2) } : x))} className="h-7 w-7 rounded-full hover:bg-surface-2">
                  A−
                </button>
                <span className="w-6 text-center tabular-nums text-muted">{it.size}</span>
                <button type="button" title="Bigger text" onClick={() => setItem(active.i, (x) => (x.t === "text" ? { ...x, size: Math.min(72, x.size + 2) } : x))} className="h-7 w-7 rounded-full hover:bg-surface-2">
                  A+
                </button>
              </>
            )}
            <button
              type="button"
              title="Delete (⌫)"
              aria-label="Delete"
              onClick={() => {
                setItem(active.i, () => null);
                setActive(null);
              }}
              className="h-7 w-7 inline-flex items-center justify-center rounded-full text-critical hover:bg-surface-2"
            >
              <Trash2 className="h-4 w-4" />
            </button>
          </div>
        );
      })()}
      {onRemove && (
        <button
          type="button"
          title="Remove this page"
          aria-label="Remove this page"
          onClick={onRemove}
          className="absolute right-2 top-2 z-10 hidden group-hover:inline-flex h-7 w-7 items-center justify-center rounded-full bg-gray-200 text-gray-700 hover:bg-gray-300"
        >
          <X className="h-4 w-4" />
        </button>
      )}
    </div>
  );
}

/** An image or text box on a page; when selected: a frame and corner handles, or a textarea while typing. */
function ItemView({
  it,
  scale,
  interactive,
  selected,
  editing,
  shift,
  onDown,
  onMove,
  onUp,
  onCommit,
}: {
  it: Item;
  scale: number;
  interactive: boolean;
  selected: boolean;
  editing: boolean;
  shift?: string;
  onDown: (e: React.PointerEvent, mode: Drag["mode"]) => void;
  onMove: (e: React.PointerEvent) => void;
  onUp: () => void;
  onCommit: (text: string, contentHeight: number) => void;
}) {
  const b = itemBox(it);
  const body = {
    style: { pointerEvents: interactive ? "all" : "none", cursor: editing ? "text" : "move" } as React.CSSProperties,
    onPointerDown: (e: React.PointerEvent) => onDown(e, "move"),
    onPointerMove: onMove,
    onPointerUp: onUp,
  };
  return (
    <g transform={shift}>
      {it.t === "img" ? (
        <image href={it.src} x={it.x} y={it.y} width={it.w} height={it.h} preserveAspectRatio="none" {...body} />
      ) : (
        <foreignObject x={b.x} y={b.y} width={b.w} height={b.h} overflow="visible" {...body}>
          {editing ? (
            <textarea
              autoFocus
              defaultValue={it.text}
              placeholder="Type…"
              onPointerDown={(e) => e.stopPropagation()}
              onKeyDown={(e) => {
                if (e.key !== "Escape") return;
                e.stopPropagation(); // finish typing, don't close the viewer
                e.currentTarget.blur();
              }}
              onInput={(e) => {
                const ta = e.currentTarget;
                ta.style.height = "auto";
                ta.style.height = `${Math.max(b.h, ta.scrollHeight)}px`;
              }}
              onBlur={(e) => onCommit(e.currentTarget.value, e.currentTarget.scrollHeight)}
              className="block w-full resize-none overflow-hidden border-0 bg-transparent p-0 shadow-none outline-none ring-0 focus:outline-none focus:ring-0"
              style={{ ...textStyle(it), height: b.h, minHeight: b.h }}
            />
          ) : (
            <div style={textStyle(it)}>{it.text}</div>
          )}
        </foreignObject>
      )}
      {selected && (
        <>
          <rect
            x={b.x}
            y={b.y}
            width={b.w}
            height={b.h}
            fill="none"
            stroke="#2563eb"
            strokeWidth={1.2 / scale}
            strokeDasharray={editing ? `${4 / scale} ${3 / scale}` : undefined}
            pointerEvents="none"
          />
          {!editing &&
            (["nw", "ne", "sw", "se"] as Corner[]).map((c) => (
              <rect
                key={c}
                x={(c[1] === "w" ? b.x : b.x + b.w) - 5 / scale}
                y={(c[0] === "n" ? b.y : b.y + b.h) - 5 / scale}
                width={10 / scale}
                height={10 / scale}
                rx={2 / scale}
                fill="#fff"
                stroke="#2563eb"
                strokeWidth={1.2 / scale}
                style={{ pointerEvents: "all", cursor: c === "nw" || c === "se" ? "nwse-resize" : "nesw-resize" }}
                onPointerDown={(e) => onDown(e, c)}
                onPointerMove={onMove}
                onPointerUp={onUp}
              />
            ))}
        </>
      )}
    </g>
  );
}

/** Any colour, via the system colour picker (a rainbow swatch; shows the colour once picked). */
function CustomColor({
  value,
  active,
  small,
  onChange,
}: {
  value: string;
  active?: boolean;
  small?: boolean;
  onChange: (c: string) => void;
}) {
  return (
    <label
      title="Custom colour"
      className={cn(
        "relative shrink-0 cursor-pointer rounded-full border-2 ring-1 ring-white/30",
        small ? "h-5 w-5" : "h-6 w-6",
        active ? "border-fg" : "border-transparent"
      )}
      style={{ background: active ? value : "conic-gradient(red, yellow, lime, cyan, blue, magenta, red)" }}
    >
      <input
        type="color"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        aria-label="Custom colour"
        className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
      />
    </label>
  );
}

/** What's left of a stroke after the partial eraser passed over it at `probes`: 0, 1 or more pieces. */
function cutStroke(s: Stroke, probes: number[][], radius: number): Stroke[] {
  const reach2 = (radius + s.w / 2) ** 2;
  const step = Math.max(0.5, radius / 3);
  // Fill in sparse stretches so the cut lands where the eraser was, not at the nearest sample.
  const p = s.pts;
  const dense = p.slice(0, 2);
  for (let i = 2; i < p.length - 1; i += 2) {
    const [ax, ay, bx, by] = [p[i - 2], p[i - 1], p[i], p[i + 1]];
    const k = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / step));
    for (let j = 1; j < k; j++) dense.push(round(ax + ((bx - ax) * j) / k), round(ay + ((by - ay) * j) / k));
    dense.push(bx, by);
  }
  const out: Stroke[] = [];
  let run: number[] = [];
  const flush = () => {
    if (run.length >= 4) {
      const piece: Stroke = { c: s.c, w: s.w, pts: run };
      if (s.hl) piece.hl = true;
      if (s.sh) piece.sh = true;
      out.push(piece);
    }
    run = [];
  };
  for (let i = 0; i < dense.length - 1; i += 2) {
    const [x, y] = [dense[i], dense[i + 1]];
    if (probes.some(([px, py]) => (px - x) ** 2 + (py - y) ** 2 <= reach2)) flush();
    else run.push(x, y);
  }
  flush();
  return out;
}

// Memoised: a stroke object never changes (an edit makes a new one), so writing
// the next one doesn't recompute all the others.
const StrokePath = memo(function StrokePath({ s }: { s: Stroke }) {
  return (
    <path
      d={s.sh ? polyD(s.pts) : strokeD(s.pts)}
      fill="none"
      stroke={s.c}
      strokeWidth={s.w}
      strokeLinecap="round"
      strokeLinejoin="round"
      opacity={s.hl ? 0.35 : 1}
      style={s.hl ? { mixBlendMode: "multiply" } : undefined}
    />
  );
});

/** Capture keeps a drag going outside the page. It throws if the pointer is already gone. */
function capture(e: React.PointerEvent) {
  try {
    e.currentTarget.setPointerCapture(e.pointerId);
  } catch {
    /* the stroke still works, it just ends at the page edge */
  }
}

/** Release canvas memory now rather than whenever it gets garbage-collected. */
function freeCanvases(el: HTMLElement | null) {
  el?.querySelectorAll("canvas").forEach((c) => (c.width = c.height = 0));
}

const mapRound = (b: { x: number; y: number; w: number; h: number }) => ({ x: round(b.x), y: round(b.y), w: round(b.w), h: round(b.h) });

function textStyle(it: Extract<Item, { t: "text" }>): React.CSSProperties {
  return {
    fontSize: it.size,
    lineHeight: 1.25,
    color: it.c,
    fontFamily: "Helvetica, Arial, sans-serif",
    whiteSpace: "pre-wrap",
    overflowWrap: "anywhere",
    padding: 0,
    margin: 0,
  };
}

function itemBox(it: Item) {
  if (it.t === "img") return { x: it.x, y: it.y, w: it.w, h: it.h };
  if (it.w) return { x: it.x, y: it.y, w: it.w, h: it.h ?? it.size * 1.25 };
  const lines = it.text.split("\n");
  // ponytail: approximate text box (0.55em per char) — good enough for erasing.
  return { x: it.x, y: it.y, w: Math.max(...lines.map((l) => l.length)) * it.size * 0.55, h: lines.length * it.size * 1.2 };
}

function applyDrag(it: Item, d: Drag): Item {
  if (d.mode === "move") return { ...it, x: round(it.x + d.dx), y: round(it.y + d.dy) };
  // Corner resize: the opposite corner stays put. Images keep their aspect ratio.
  const b = itemBox(it);
  const west = d.mode[1] === "w";
  const north = d.mode[0] === "n";
  const w = Math.max(16, west ? b.w - d.dx : b.w + d.dx);
  const h = it.t === "img" ? (w * b.h) / b.w : Math.max(12, north ? b.h - d.dy : b.h + d.dy);
  return {
    ...it,
    x: round(west ? b.x + b.w - w : b.x),
    y: round(north ? b.y + b.h - h : b.y),
    w: round(w),
    h: round(h),
  };
}

/** Shrink pasted/picked images to ≤1600px so notes stay small. */
async function downscale(file: Blob): Promise<{ src: string; w: number; h: number }> {
  const bmp = await createImageBitmap(file);
  const k = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(bmp.width * k);
  canvas.height = Math.round(bmp.height * k);
  canvas.getContext("2d")!.drawImage(bmp, 0, 0, canvas.width, canvas.height);
  const png = file.type === "image/png";
  return {
    src: canvas.toDataURL(png ? "image/png" : "image/jpeg", 0.85),
    w: canvas.width * 0.75, // px → pt at 96 dpi
    h: canvas.height * 0.75,
  };
}

type Box = { x: number; y: number; w: number; h: number };

// ── Sync ops (mirrors apply_ops in app/routers/notes.py) ──
type Kind = "strokes" | "items";
type Op =
  | { op: "put"; slot: string; kind: Kind; el: Stroke | Item }
  | { op: "del"; slot: string; kind: Kind; id: string }
  | { op: "layout"; layout: string[] };

const newId = () => Math.random().toString(36).slice(2, 12);

// ── Apple Pencil vs finger ──
// Browsers report pointerType "pen" for an Apple Pencil and "touch" for a finger.
// Once this device has seen a pencil, fingers stop drawing and scroll instead
// (like GoodNotes). Devices that never had one (phones, mouse) are unaffected.
const PENCIL_KEY = "openstudy.pencilSeen";
let pencilSeen = (() => {
  try {
    return localStorage.getItem(PENCIL_KEY) === "1";
  } catch {
    return false;
  }
})();
function notePencil() {
  if (pencilSeen) return;
  pencilSeen = true;
  try {
    localStorage.setItem(PENCIL_KEY, "1");
  } catch {
    /* private mode: remembered for this visit only */
  }
}
const pencilOnly = () => pencilSeen;

/** New strokes/items get an id: their identity for syncing. */
function withIds(n: Notes): Notes {
  let changed = false;
  const fix = <T extends { id?: string }>(xs?: T[]) => {
    if (!xs?.some((x) => !x.id)) return xs;
    changed = true;
    return xs.map((x) => (x.id ? x : { ...x, id: newId() }));
  };
  const pages: Notes["pages"] = {};
  for (const [slot, p] of Object.entries(n.pages)) {
    const strokes = fix(p.strokes);
    const items = fix(p.items);
    pages[slot] = strokes === p.strokes && items === p.items ? p : { ...p, strokes, items };
  }
  return changed ? { ...n, pages } : n;
}

/** The ops that turn `a` into `b`: elements compared by id, changed = a new object. */
function diffNotes(a: Notes, b: Notes, defaultLayout: string[]): Op[] {
  const ops: Op[] = [];
  if (a.layout !== b.layout) ops.push({ op: "layout", layout: b.layout ?? defaultLayout });
  for (const slot of new Set([...Object.keys(a.pages), ...Object.keys(b.pages)])) {
    const pa = a.pages[slot] ?? {};
    const pb = b.pages[slot] ?? {};
    if (pa === pb) continue;
    for (const kind of ["strokes", "items"] as const) {
      const xa: (Stroke | Item)[] = pa[kind] ?? [];
      const xb: (Stroke | Item)[] = pb[kind] ?? [];
      if (xa === xb) continue;
      const before = new Map(xa.map((x) => [x.id, x]));
      const after = new Set(xb.map((x) => x.id));
      for (const x of xb) if (before.get(x.id) !== x) ops.push({ op: "put", slot, kind, el: x });
      for (const x of xa) if (!after.has(x.id)) ops.push({ op: "del", slot, kind, id: x.id! });
    }
  }
  return ops;
}

function applyOps(n: Notes, ops: Op[]): Notes {
  const out: Notes = { ...n, pages: { ...n.pages } };
  for (const op of ops) {
    if (op.op === "layout") {
      out.layout = op.layout;
      continue;
    }
    const page = { ...(out.pages[op.slot] ?? {}) };
    const arr: (Stroke | Item)[] = [...(page[op.kind] ?? [])];
    const id = op.op === "put" ? op.el.id : op.id;
    const at = arr.findIndex((x) => x.id === id);
    if (op.op === "del") {
      if (at >= 0) arr.splice(at, 1);
    } else if (at < 0) arr.push(op.el);
    else arr[at] = op.el;
    if (op.kind === "strokes") page.strokes = arr as Stroke[];
    else page.items = arr as Item[];
    out.pages[op.slot] = page;
  }
  return out;
}

/** Keep the old object for every unchanged element, so selections (held by identity) survive a sync. */
function reuseUnchanged(next: Notes, prev: Notes | null): Notes {
  if (!prev) return next;
  const keep = <T extends { id?: string }>(xs?: T[], old?: T[]) => {
    if (!xs || !old) return xs;
    const byId = new Map(old.map((o) => [o.id, o]));
    return xs.map((x) => {
      const o = byId.get(x.id);
      return o && JSON.stringify(o) === JSON.stringify(x) ? o : x;
    });
  };
  const pages: Notes["pages"] = {};
  for (const [slot, p] of Object.entries(next.pages)) {
    const q = prev.pages[slot];
    pages[slot] = { ...p, strokes: keep(p.strokes, q?.strokes), items: keep(p.items, q?.items) };
  }
  return { ...next, pages };
}

function saveBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** Draw a page's notes on a 2D canvas (already transformed to page points) — the screenshot's overlay. */
async function drawNotes(g: CanvasRenderingContext2D, notes?: PageNotes) {
  for (const s of notes?.strokes ?? []) {
    g.save();
    g.strokeStyle = s.c;
    g.lineWidth = s.w;
    g.lineCap = "round";
    g.lineJoin = "round";
    if (s.hl) {
      g.globalAlpha = 0.35;
      g.globalCompositeOperation = "multiply";
    }
    g.stroke(new Path2D(s.sh ? polyD(s.pts) : strokeD(s.pts)));
    g.restore();
  }
  for (const it of notes?.items ?? []) {
    if (it.t === "img") {
      const img = new Image();
      img.src = it.src;
      await img.decode().catch(() => {});
      g.drawImage(img, it.x, it.y, it.w, it.h);
      continue;
    }
    g.fillStyle = it.c;
    g.font = `${it.size}px Helvetica, Arial, sans-serif`;
    g.textBaseline = "top";
    const lh = it.size * 1.25;
    const lines = it.w ? wrapLines(g, it.text, it.w) : it.text.split("\n");
    lines.forEach((line, i) => g.fillText(line, it.x, it.y + i * lh + (lh - it.size) / 2));
  }
}

/** Word-wrap like the on-page text box (pre-wrap, break long words). */
function wrapLines(g: CanvasRenderingContext2D, text: string, width: number) {
  const out: string[] = [];
  for (const para of text.split("\n")) {
    let line = "";
    for (const word of para.split(/(\s+)/)) {
      const next = line + word;
      if (g.measureText(next).width <= width || !line) {
        line = next;
      } else {
        out.push(line.trimEnd());
        line = word.trimStart();
      }
    }
    out.push(line);
  }
  return out;
}

function pointInPolygon(x: number, y: number, poly: number[]) {
  let inside = false;
  for (let i = 0, j = poly.length - 2; i < poly.length - 1; j = i, i += 2) {
    const [xi, yi, xj, yj] = [poly[i], poly[i + 1], poly[j], poly[j + 1]];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function boundsOf(strokes: Stroke[], items: Item[]) {
  let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const st of strokes) {
    for (let i = 0; i < st.pts.length - 1; i += 2) {
      x0 = Math.min(x0, st.pts[i] - st.w / 2);
      x1 = Math.max(x1, st.pts[i] + st.w / 2);
      y0 = Math.min(y0, st.pts[i + 1] - st.w / 2);
      y1 = Math.max(y1, st.pts[i + 1] + st.w / 2);
    }
  }
  for (const it of items) {
    const b = itemBox(it);
    [x0, y0, x1, y1] = [Math.min(x0, b.x), Math.min(y0, b.y), Math.max(x1, b.x + b.w), Math.max(y1, b.y + b.h)];
  }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}
