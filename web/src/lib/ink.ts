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
