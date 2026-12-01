/* Handwriting plumbing for the PDF viewer: stroke shape, the live (in-progress)
 * stroke, palm rejection and finger scrolling.
 *
 * The stroke being written is painted straight onto a canvas from the pointer
 * events. It never goes through React state: re-rendering the page for every
 * Pencil sample made writing slower the more was already on the page. */

/** Smooth SVG path through [x, y, x, y, …]: curves between segment midpoints. */
export function strokeD(pts: number[]): string {
  const n = pts.length;
  if (n < 2) return "";
  if (n === 2) return `M${pts[0]} ${pts[1]}h0`; // a tap draws a dot
  let d = `M${pts[0]} ${pts[1]}`;
  for (let i = 2; i < n - 3; i += 2) {
    d += `Q${pts[i]} ${pts[i + 1]} ${(pts[i] + pts[i + 2]) / 2} ${(pts[i + 1] + pts[i + 3]) / 2}`;
  }
  return `${d}L${pts[n - 2]} ${pts[n - 1]}`;
}

/** Append (x, y) unless it's closer than `minDist` to the last point. */
export function addPoint(pts: number[], x: number, y: number, minDist: number): boolean {
  const n = pts.length;
  if (n >= 2 && Math.hypot(x - pts[n - 2], y - pts[n - 1]) < minDist) return false;
  pts.push(x, y);
  return true;
}

export type LiveStroke = {
  id: number; // pointerId
  touch: boolean; // drawn by a finger (discarded if it turns out to be a palm)
  hl: boolean;
  c: string;
  w: number;
  pts: number[];
  drawn: number; // points already painted
  /** Straight segments: a shape (from the shape tool, or a recognised stroke). */
  sh?: boolean;
  /** Shape tool: what is being dragged out, and from where. */
  kind?: ShapeKind;
  from?: [number, number];
  /** A recognised shape that no longer follows the pen. */
  locked?: boolean;
};

const MAX_LIVE_PIXELS = 6_000_000;

/** Size and clear the live canvas for a page of w×h points shown at `scale`. */
export function prepareLive(canvas: HTMLCanvasElement, w: number, h: number, scale: number, s: LiveStroke) {
  const dpr = window.devicePixelRatio || 1;
  const k = Math.min(scale * dpr, Math.sqrt(MAX_LIVE_PIXELS / (w * h)));
  const [cw, ch] = [Math.round(w * k), Math.round(h * k)];
  if (canvas.width !== cw || canvas.height !== ch) {
    canvas.width = cw;
    canvas.height = ch;
  }
  const g = canvas.getContext("2d")!;
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.clearRect(0, 0, cw, ch);
  g.setTransform(k, 0, 0, k, 0, 0);
  g.lineCap = "round";
  g.lineJoin = "round";
  g.lineWidth = s.w;
  g.strokeStyle = s.c;
  // The marker's translucency is on the element, so overlapping pieces don't darken.
  canvas.style.opacity = s.hl ? "0.35" : "1";
  canvas.style.mixBlendMode = s.hl ? "multiply" : "normal";
}

/** Paint only the part of the stroke that isn't on the canvas yet (same curves as strokeD). */
export function paintLive(canvas: HTMLCanvasElement, s: LiveStroke) {
  const g = canvas.getContext("2d")!;
  const p = s.pts;
  if (s.sh) {
    // Shapes change as a whole while they're dragged: repaint them.
    g.save();
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, canvas.width, canvas.height);
    g.restore();
    g.stroke(new Path2D(polyD(p)));
    s.drawn = p.length / 2;
    return;
  }
  const count = p.length / 2;
  if (count <= s.drawn) return;
  g.beginPath();
  if (s.drawn === 0) {
    g.moveTo(p[0], p[1]);
    g.lineTo(p[0] + 0.01, p[1]); // the dot where the pen landed
  }
  for (let i = Math.max(1, s.drawn); i < count; i++) {
    const [ax, ay, bx, by] = [p[2 * i - 2], p[2 * i - 1], p[2 * i], p[2 * i + 1]];
    if (i === 1) {
      g.moveTo(ax, ay);
      g.lineTo((ax + bx) / 2, (ay + by) / 2);
    } else {
      g.moveTo((p[2 * i - 4] + ax) / 2, (p[2 * i - 3] + ay) / 2);
      g.quadraticCurveTo(ax, ay, (ax + bx) / 2, (ay + by) / 2);
    }
  }
  g.stroke();
  s.drawn = count;
}

export function clearLive(canvas: HTMLCanvasElement | null) {
  const g = canvas?.getContext("2d");
  if (!canvas || !g) return;
  g.save();
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.clearRect(0, 0, canvas.width, canvas.height);
  g.restore();
}

// ── Palm rejection ──
// A hand resting on the screen arrives as ordinary "touch" pointers. While the
// pencil is writing (and for a moment between letters) touches are ignored.
// Time-based, so a lost pointerup can never leave fingers disabled.
const PALM_QUIET_MS = 500;
let lastPen = -Infinity;
export const penTouched = () => {
  lastPen = performance.now();
};
export const penActive = () => performance.now() - lastPen < PALM_QUIET_MS;

// ── Finger scrolling (with momentum) while a drawing tool is selected ──
type Pan = {
  id: number;
  el: HTMLElement;
  x: number;
  y: number;
  t: number;
  vx: number; // px per ms
  vy: number;
  started: number;
  from: [number, number]; // scroll position when the finger landed
};
let pan: Pan | null = null;
let glide = 0;

export const stopGlide = () => cancelAnimationFrame(glide);

export function startPan(el: HTMLElement, id: number, x: number, y: number) {
  stopGlide();
  const now = performance.now();
  pan = { id, el, x, y, t: now, vx: 0, vy: 0, started: now, from: [el.scrollLeft, el.scrollTop] };
}

export const panning = (id: number) => pan?.id === id;
export const panActive = () => !!pan && performance.now() - pan.t < 1500;

export function movePan(id: number, x: number, y: number) {
  if (!pan || pan.id !== id) return;
  const now = performance.now();
  const [dx, dy] = [pan.x - x, pan.y - y];
  const dt = Math.max(1, now - pan.t);
  pan.el.scrollBy(dx, dy);
  pan.vx = 0.7 * (dx / dt) + 0.3 * pan.vx;
  pan.vy = 0.7 * (dy / dt) + 0.3 * pan.vy;
  pan.x = x;
  pan.y = y;
  pan.t = now;
}

export function endPan(id: number) {
  if (!pan || pan.id !== id) return;
  const { el, t } = pan;
  let { vx, vy } = pan;
  pan = null;
  if (performance.now() - t > 80) return; // the finger rested before lifting
  let last = performance.now();
  const step = (now: number) => {
    const dt = Math.min(40, Math.max(0, now - last));
    last = now;
    el.scrollBy(vx * dt, vy * dt);
    const k = Math.exp(-dt / 325);
    vx *= k;
    vy *= k;
    if (Math.hypot(vx, vy) > 0.03) glide = requestAnimationFrame(step);
  };
  if (Math.hypot(vx, vy) > 0.15) glide = requestAnimationFrame(step);
}

/** Stop scrolling. `undoRecent`: the touch landed just before the pencil, so it
 *  was the writing hand — put the page back where it was. */
export function cancelPan(undoRecent = false) {
  stopGlide();
  if (pan && undoRecent && performance.now() - pan.started < 700) {
    pan.el.scrollLeft = pan.from[0];
    pan.el.scrollTop = pan.from[1];
  }
  pan = null;
}

// ── Shapes ──
// A shape is saved as an ordinary stroke whose points are joined by straight
// lines (`sh: true`), so the eraser, lasso, undo, sync and export need nothing new.

export type ShapeKind = "line" | "arrow" | "rect" | "ellipse" | "triangle";

/** SVG path joining the points with straight segments. */
export function polyD(pts: number[]): string {
  if (pts.length < 2) return "";
  let d = `M${pts[0]} ${pts[1]}`;
  if (pts.length === 2) return `${d}h0`;
  for (let i = 2; i < pts.length - 1; i += 2) d += `L${pts[i]} ${pts[i + 1]}`;
  return d;
}

const r1 = (v: number) => Math.round(v * 10) / 10;

function ellipsePts(cx: number, cy: number, a: number, b: number): number[] {
  const out: number[] = [];
  const n = 72;
  for (let i = 0; i <= n; i++) {
    const t = (i / n) * Math.PI * 2;
    out.push(r1(cx + a * Math.cos(t)), r1(cy + b * Math.sin(t)));
  }
  return out;
}

/** Snap a direction to horizontal / vertical / 45° when it is within `tol` radians. */
function snapAngle(x0: number, y0: number, x1: number, y1: number, tol: number): [number, number] {
  const len = Math.hypot(x1 - x0, y1 - y0);
  const ang = Math.atan2(y1 - y0, x1 - x0);
  const step = Math.PI / 4;
  const near = Math.round(ang / step) * step;
  if (Math.abs(ang - near) > tol) return [x1, y1];
  return [x0 + len * Math.cos(near), y0 + len * Math.sin(near)];
}

/** Points for a shape dragged from (x0, y0) to (x1, y1). `even`: square / circle / 45° steps. */
export function shapePts(kind: ShapeKind, x0: number, y0: number, x1: number, y1: number, w: number, even = false): number[] {
  if (kind === "line" || kind === "arrow") {
    [x1, y1] = snapAngle(x0, y0, x1, y1, even ? Math.PI / 8 : (3 * Math.PI) / 180);
    const line = [r1(x0), r1(y0), r1(x1), r1(y1)];
    if (kind === "line") return line;
    const len = Math.hypot(x1 - x0, y1 - y0);
    if (len < 1) return line;
    const head = Math.min(len * 0.4, 7 + w * 3);
    const ang = Math.atan2(y1 - y0, x1 - x0);
    const wing = (s: number) => [r1(x1 - head * Math.cos(ang + s * 0.45)), r1(y1 - head * Math.sin(ang + s * 0.45))];
    return [...line, ...wing(1), r1(x1), r1(y1), ...wing(-1)];
  }
  if (even) {
    const s = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0));
    x1 = x0 + Math.sign(x1 - x0 || 1) * s;
    y1 = y0 + Math.sign(y1 - y0 || 1) * s;
  }
  const [l, t, r, b] = [Math.min(x0, x1), Math.min(y0, y1), Math.max(x0, x1), Math.max(y0, y1)];
  if (kind === "rect") return [l, t, r, t, r, b, l, b, l, t].map(r1);
  if (kind === "triangle") return [(l + r) / 2, t, r, b, l, b, (l + r) / 2, t].map(r1);
  return ellipsePts((l + r) / 2, (t + b) / 2, (r - l) / 2, (b - t) / 2);
}

// Recognising a hand-drawn shape (the pen held still at the end of a stroke).

function distToSeg(px: number, py: number, ax: number, ay: number, bx: number, by: number) {
  const [dx, dy] = [bx - ax, by - ay];
  const l2 = dx * dx + dy * dy;
  const t = l2 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l2)) : 0;
  return Math.hypot(px - ax - t * dx, py - ay - t * dy);
}

/** Ramer-Douglas-Peucker between point indices `from` and `to`; pushes the kept indices. */
function rdp(p: number[], from: number, to: number, eps: number, out: number[]) {
  let [far, at] = [0, -1];
  for (let i = from + 1; i < to; i++) {
    const d = distToSeg(p[2 * i], p[2 * i + 1], p[2 * from], p[2 * from + 1], p[2 * to], p[2 * to + 1]);
    if (d > far) [far, at] = [d, i];
  }
  if (at >= 0 && far > eps) {
    rdp(p, from, at, eps, out);
    out.push(at);
    rdp(p, at, to, eps, out);
  }
}

/** Drop corners where the outline barely turns (closed: the list wraps around). */
function dropFlat(c: number[][], closed: boolean): number[][] {
  let changed = true;
  while (changed && c.length > (closed ? 3 : 2)) {
    changed = false;
    for (let i = closed ? 0 : 1; i < (closed ? c.length : c.length - 1); i++) {
      const a = c[(i - 1 + c.length) % c.length];
      const b = c[i];
      const d = c[(i + 1) % c.length];
      const v1 = [a[0] - b[0], a[1] - b[1]];
      const v2 = [d[0] - b[0], d[1] - b[1]];
      const n1 = Math.hypot(v1[0], v1[1]);
      const n2 = Math.hypot(v2[0], v2[1]);
      // Two corners on top of each other, or a turn of less than ~22°: not a corner.
      if (n1 < 1e-6 || n2 < 1e-6 || (v1[0] * v2[0] + v1[1] * v2[1]) / (n1 * n2) < -0.93) {
        c.splice(i, 1);
        changed = true;
        break;
      }
    }
  }
  return c;
}

function meanDistToPoly(p: number[], c: number[][], closed: boolean): number {
  let sum = 0;
  const m = closed ? c.length : c.length - 1;
  for (let i = 0; i < p.length; i += 2) {
    let best = Infinity;
    for (let j = 0; j < m; j++) {
      const [a, b] = [c[j], c[(j + 1) % c.length]];
      best = Math.min(best, distToSeg(p[i], p[i + 1], a[0], a[1], b[0], b[1]));
    }
    sum += best;
  }
  return sum / (p.length / 2);
}

/** Straighten edges that are within a few degrees of horizontal / vertical. */
function squareUp(c: number[][], closed: boolean): number[][] {
  const tol = Math.tan((8 * Math.PI) / 180);
  const m = closed ? c.length : c.length - 1;
  for (let j = 0; j < m; j++) {
    const [a, b] = [c[j], c[(j + 1) % c.length]];
    const [dx, dy] = [b[0] - a[0], b[1] - a[1]];
    if (Math.abs(dy) <= Math.abs(dx) * tol) {
      a[1] = b[1] = (a[1] + b[1]) / 2;
    } else if (Math.abs(dx) <= Math.abs(dy) * tol) {
      a[0] = b[0] = (a[0] + b[0]) / 2;
    }
  }
  return c;
}

export type Recognised = { kind: "line" | "shape"; pts: number[] };

/** Turn a hand-drawn stroke into a clean line, polygon or ellipse; null when it is none of them. */
export function recognizeShape(pts: number[]): Recognised | null {
  const n = pts.length / 2;
  if (n < 3) return null;
  let [l, t, r, b] = [Infinity, Infinity, -Infinity, -Infinity];
  let len = 0;
  for (let i = 0; i < pts.length; i += 2) {
    l = Math.min(l, pts[i]);
    r = Math.max(r, pts[i]);
    t = Math.min(t, pts[i + 1]);
    b = Math.max(b, pts[i + 1]);
    if (i) len += Math.hypot(pts[i] - pts[i - 2], pts[i + 1] - pts[i - 1]);
  }
  const diag = Math.hypot(r - l, b - t);
  if (diag < 10) return null; // too small to mean a shape
  const [sx, sy, ex, ey] = [pts[0], pts[1], pts[pts.length - 2], pts[pts.length - 1]];
  const chord = Math.hypot(ex - sx, ey - sy);

  // A straight line.
  if (chord > 0.85 * len) {
    let dev = 0;
    for (let i = 0; i < pts.length; i += 2) dev = Math.max(dev, distToSeg(pts[i], pts[i + 1], sx, sy, ex, ey));
    if (dev < Math.max(2, 0.08 * chord)) {
      const [x1, y1] = snapAngle(sx, sy, ex, ey, (5 * Math.PI) / 180);
      return { kind: "line", pts: [sx, sy, x1, y1].map(r1) };
    }
  }

  const eps = 0.06 * diag;
  const closed = chord < 0.22 * diag && len > 2 * diag;
  if (closed) {
    // Polygon: split at the point farthest from the start and simplify both halves.
    let [far, at] = [0, 0];
    for (let i = 1; i < n; i++) {
      const d = Math.hypot(pts[2 * i] - sx, pts[2 * i + 1] - sy);
      if (d > far) [far, at] = [d, i];
    }
    const idx = [0];
    rdp(pts, 0, at, eps, idx);
    idx.push(at);
    rdp(pts, at, n - 1, eps, idx);
    let corners = idx.map((i) => [pts[2 * i], pts[2 * i + 1]]);
    // The pen comes back to where it started: the start is not an extra corner.
    const z = [ex, ey];
    const zd = Math.min(...corners.map((c) => Math.hypot(c[0] - z[0], c[1] - z[1])));
    if (zd > 0.22 * diag) corners.push(z);
    corners = dropFlat(corners, true);
    const polyErr = corners.length >= 3 ? meanDistToPoly(pts, corners, true) / diag : Infinity;

    // Ellipse fitted to the bounding box.
    const [cx, cy, a, bb] = [(l + r) / 2, (t + b) / 2, (r - l) / 2, (b - t) / 2];
    let ellErr = 0;
    for (let i = 0; i < pts.length; i += 2) {
      const k = Math.hypot((pts[i] - cx) / (a || 1), (pts[i + 1] - cy) / (bb || 1));
      ellErr += Math.abs(k - 1) * ((a + bb) / 2);
    }
    ellErr = ellErr / n / diag;

    if (corners.length >= 3 && corners.length <= 6 && polyErr < 0.035 && polyErr <= ellErr) {
      const c = squareUp(corners, true);
      return { kind: "shape", pts: [...c.flat(), ...c[0]].map(r1) };
    }
    if (ellErr < 0.05) {
      // Nearly round: a circle.
      const [ra, rb] = Math.abs(a - bb) / Math.max(a, bb) < 0.15 ? [(a + bb) / 2, (a + bb) / 2] : [a, bb];
      return { kind: "shape", pts: ellipsePts(cx, cy, ra, rb) };
    }
    return null;
  }

  // An open zig-zag of 2-3 straight pieces (an angle, axes, a tick...).
  const idx = [0];
  rdp(pts, 0, n - 1, eps, idx);
  idx.push(n - 1);
  const corners = dropFlat(idx.map((i) => [pts[2 * i], pts[2 * i + 1]]), false);
  if (corners.length >= 3 && corners.length <= 4 && meanDistToPoly(pts, corners, false) / diag < 0.03) {
    return { kind: "shape", pts: squareUp(corners, false).flat().map(r1) };
  }
  return null;
}
