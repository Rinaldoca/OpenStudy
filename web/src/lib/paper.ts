/* Paper templates for blank pages (PDF viewer) and new sheets.
 * Geometry is in PDF points, origin top-left. KEEP IN SYNC with
 * app/services/paper.py, which draws the same layers into exported PDFs. */

export type PaperKind = "blank" | "lined" | "grid" | "dots" | "cornell";

export const PAPER_KINDS: { kind: PaperKind; label: string }[] = [
  { kind: "blank", label: "Blank" },
  { kind: "lined", label: "Lined" },
  { kind: "grid", label: "Grid" },
  { kind: "dots", label: "Dotted" },
  { kind: "cornell", label: "Cornell notes" },
];

/** One colour of ink: segments [x1, y1, x2, y2]. `round`: zero-length segments are dots. */
export type PaperLayer = { color: string; width: number; round?: boolean; segs: number[][] };

const LINE = "#bfd0e6";
const FAINT = "#d3dae6";

export function paperLayers(kind: PaperKind, w: number, h: number): PaperLayer[] {
  if (kind === "lined") {
    const segs: number[][] = [];
    for (let y = 72; y <= h - 36; y += 26) segs.push([0, y, w, y]);
    return [
      { color: LINE, width: 0.7, segs },
      { color: "#f0a3a3", width: 0.8, segs: [[58, 0, 58, h]] },
    ];
  }
  if (kind === "grid") {
    const segs: number[][] = [];
    for (let x = 20; x < w; x += 20) segs.push([x, 0, x, h]);
    for (let y = 20; y < h; y += 20) segs.push([0, y, w, y]);
    return [{ color: FAINT, width: 0.5, segs }];
  }
  if (kind === "dots") {
    const segs: number[][] = [];
    for (let x = 20; x < w; x += 20) for (let y = 20; y < h; y += 20) segs.push([x, y, x, y]);
    return [{ color: "#8d98ab", width: 1.6, round: true, segs }];
  }
  if (kind === "cornell") {
    const cue = Math.floor(w * 0.28 + 0.5);
    const sum = h - 120;
    const rules: number[][] = [];
    for (let y = 90; y < sum; y += 26) rules.push([cue, y, w, y]);
    return [
      { color: FAINT, width: 0.5, segs: rules },
      { color: "#9aa7bb", width: 0.9, segs: [[0, 64, w, 64], [cue, 64, cue, sum], [0, sum, w, sum]] },
    ];
  }
  return [];
}

/** SVG path data for one layer. */
export function layerPath(l: PaperLayer): string {
  return l.segs.map(([x1, y1, x2, y2]) => (x1 === x2 && y1 === y2 ? `M${x1} ${y1}h0` : `M${x1} ${y1}L${x2} ${y2}`)).join("");
}

/** Paint the template onto a canvas already transformed to page points. */
export function drawPaper(g: CanvasRenderingContext2D, kind: PaperKind, w: number, h: number) {
  for (const l of paperLayers(kind, w, h)) {
    g.save();
    g.strokeStyle = l.color;
    g.lineWidth = l.width;
    g.lineCap = l.round ? "round" : "butt";
    g.stroke(new Path2D(layerPath(l)));
    g.restore();
  }
}

const KINDS = new Set<string>(PAPER_KINDS.map((p) => p.kind));

/** Template of a page slot: blank pages are `b:<id>` or `b:<id>.<kind>`. */
export function paperOf(slot: string): PaperKind {
  const k = slot.startsWith("b:") ? slot.split(".")[1] : undefined;
  return k && KINDS.has(k) ? (k as PaperKind) : "blank";
}
