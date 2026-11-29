import { sideMid, type EdgeSpec, type Point, type Rect, type Side } from "./types";

/** React Flow's default bezier (curvature 0.25): the control point off one end. */
function control(side: Side, p: Point, q: Point): Point {
  const off = (d: number) => (d >= 0 ? 0.5 * d : 0.25 * 25 * Math.sqrt(-d));
  if (side === "left") return { x: p.x - off(p.x - q.x), y: p.y };
  if (side === "right") return { x: p.x + off(q.x - p.x), y: p.y };
  if (side === "top") return { x: p.x, y: p.y - off(p.y - q.y) };
  return { x: p.x, y: p.y + off(q.y - p.y) };
}

function bezier(s: Point, sSide: Side, t: Point, tSide: Side): [Point, Point] {
  return [control(sSide, s, t), control(tSide, t, s)];
}

function sample(s: Point, c1: Point, c2: Point, t: Point, n: number): Point[] {
  const out: Point[] = [];
  for (let i = 0; i <= n; i++) {
    const u = i / n;
    const v = 1 - u;
    out.push({
      x: v * v * v * s.x + 3 * v * v * u * c1.x + 3 * v * u * u * c2.x + u * u * u * t.x,
      y: v * v * v * s.y + 3 * v * v * u * c1.y + 3 * v * u * u * c2.y + u * u * u * t.y,
    });
  }
  return out;
}

/**
 * The line an edge draws, as a polyline (curves sampled), in the same frame as the boxes.
 * It ends at the middle of the target's `toSide`. For checks and tests; `pathD` draws it.
 */
export function routeOf(e: EdgeSpec, from: Rect, to: Rect, samples = 24): Point[] {
  const t = sideMid(to, e.toSide);
  const pts = e.points ?? [sideMid(from, e.fromSide)];
  if (e.style === "curve") {
    const end = pts.length > 1 ? pts[1] : t;
    const [c1, c2] = bezier(pts[0], e.fromSide, end, e.toSide);
    const head = sample(pts[0], c1, c2, end, samples);
    return pts.length > 1 ? [...head, ...pts.slice(2), t] : head;
  }
  return [...pts, t];
}

const f = (n: number) => Math.round(n * 100) / 100;

/** A polyline with its corners rounded by up to `r`. */
function rounded(pts: Point[], r: number): string {
  let d = `M${f(pts[0].x)},${f(pts[0].y)}`;
  for (let i = 1; i < pts.length - 1; i++) {
    const p = pts[i - 1];
    const c = pts[i];
    const n = pts[i + 1];
    const l1 = Math.hypot(c.x - p.x, c.y - p.y);
    const l2 = Math.hypot(n.x - c.x, n.y - c.y);
    const k = Math.min(r, l1 / 2, l2 / 2);
    if (k < 0.5) {
      d += ` L${f(c.x)},${f(c.y)}`;
      continue;
    }
    const a = { x: c.x + ((p.x - c.x) / l1) * k, y: c.y + ((p.y - c.y) / l1) * k };
    const b = { x: c.x + ((n.x - c.x) / l2) * k, y: c.y + ((n.y - c.y) / l2) * k };
    d += ` L${f(a.x)},${f(a.y)} Q${f(c.x)},${f(c.y)} ${f(b.x)},${f(b.y)}`;
  }
  const last = pts[pts.length - 1];
  return `${d} L${f(last.x)},${f(last.y)}`;
}

/**
 * SVG path for an edge with route points `pts` (its `points`, already moved to where the
 * source is drawn) ending at `t`. Elbows get rounded corners of radius `r`; straight and
 * arrow edges are sharp polylines; a curve is a bezier to its second point, then lines.
 */
export function pathD(e: Pick<EdgeSpec, "style" | "fromSide" | "toSide">, pts: readonly Point[], t: Point, r: number): string {
  if (e.style === "curve") {
    const end = pts.length > 1 ? pts[1] : t;
    const [c1, c2] = bezier(pts[0], e.fromSide, end, e.toSide);
    let d = `M${f(pts[0].x)},${f(pts[0].y)} C${f(c1.x)},${f(c1.y)} ${f(c2.x)},${f(c2.y)} ${f(end.x)},${f(end.y)}`;
    if (pts.length > 1) for (const p of [...pts.slice(2), t]) d += ` L${f(p.x)},${f(p.y)}`;
    return d;
  }
  const all = [...pts, t];
  if (all.length < 2) return "";
  return rounded(all, e.style === "straight" ? 0 : r);
}

/** SVG path for a spine (sharp polyline). */
export function spineD(pts: readonly Point[]): string {
  return pts.map((p, i) => `${i ? "L" : "M"}${f(p.x)},${f(p.y)}`).join(" ");
}
