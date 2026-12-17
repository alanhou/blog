// Irreversible image redaction.
//
// Pixelation and blur are reversible because every output pixel is still a
// function of the secret pixels underneath. Here, every pixel that touches a
// redacted shape is computed ONLY from: pixels outside all redacted shapes,
// the user's options, and a random seed. The original pixels inside are never
// read, so there is nothing left to reconstruct.
//
// Shapes may be rotated rectangles or ellipses. The only place original pixels
// are blended in is the outermost, anti-aliased edge of the padding band,
// which lies strictly outside the user's shape.

export type Style = 'solid' | 'mosaic' | 'blur' | 'label';
export type Kind = 'rect' | 'ellipse';

export interface Shape {
  kind: Kind;
  /** Centre, in image pixels. */
  cx: number;
  cy: number;
  /** Size before rotation, in image pixels. */
  w: number;
  h: number;
  /** Clockwise rotation in radians. */
  angle: number;
  seed: number;
}

export interface Options {
  style: Style;
  /** Fill colour for solid/label. null = use the surrounding colour. */
  color: [number, number, number] | null;
  /** Cell size for the mosaic style, in pixels. */
  block: number;
  /** Extra pixels added on every side to catch anti-aliased edges. */
  pad: number;
  /** Corner radius for rectangles in solid/label style. */
  radius: number;
}

export interface Pixels {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

/** A shape after padding, with the colour used for solid/label fills. */
export interface FilledShape {
  kind: Kind;
  cx: number;
  cy: number;
  w: number;
  h: number;
  angle: number;
  fill: [number, number, number];
}

type RGB = [number, number, number];

const RING = 8;
const FALLBACK: RGB = [128, 128, 128];
/** Pixels whose centre is within this distance of the shape count as touching it. */
const TOUCH = 1;
/** Corner radius that still keeps the unpadded corner covered: pad·√2/(√2−1). */
const COVER_RADIUS_PER_PAD = Math.SQRT2 / (Math.SQRT2 - 1);

export function luminance([r, g, b]: RGB): number {
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------- geometry ----------

/** Image point → shape-local point (shape centre at origin, unrotated). */
export function toLocal(s: Pick<Shape, 'cx' | 'cy' | 'angle'>, x: number, y: number): [number, number] {
  const cos = Math.cos(s.angle);
  const sin = Math.sin(s.angle);
  const dx = x - s.cx;
  const dy = y - s.cy;
  return [dx * cos + dy * sin, -dx * sin + dy * cos];
}

/** Shape-local point → image point. */
export function toImage(s: Pick<Shape, 'cx' | 'cy' | 'angle'>, lx: number, ly: number): [number, number] {
  const cos = Math.cos(s.angle);
  const sin = Math.sin(s.angle);
  return [s.cx + lx * cos - ly * sin, s.cy + lx * sin + ly * cos];
}

/** Signed distance from a local point to a rounded box (negative inside). */
function sdBox(x: number, y: number, hw: number, hh: number, r: number): number {
  const qx = Math.abs(x) - hw + r;
  const qy = Math.abs(y) - hh + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

/** Approximate signed distance to an ellipse; accurate near the boundary. */
function sdEllipse(x: number, y: number, a: number, b: number): number {
  const k0 = Math.hypot(x / a, y / b);
  const k1 = Math.hypot(x / (a * a), y / (b * b));
  return k1 === 0 ? -Math.min(a, b) : (k0 * (k0 - 1)) / k1;
}

function insideEllipse(x: number, y: number, a: number, b: number): boolean {
  return (x / a) ** 2 + (y / b) ** 2 <= 1;
}

interface Geometry {
  shape: Shape;
  /** Half size of the unpadded shape. */
  hw: number;
  hh: number;
  /** Half size of the padded shape. */
  phw: number;
  phh: number;
  radius: number;
  /** Bounding box of the padded shape, clamped to the image; x1/y1 exclusive. */
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  /** Coverage per pixel of the bounding box: 1 = fully replaced, 0 = untouched. */
  alpha: Float32Array;
}

function measure(shape: Shape, opts: Options, width: number, height: number): Geometry | null {
  const hw = Math.max(0.5, Math.abs(shape.w) / 2);
  const hh = Math.max(0.5, Math.abs(shape.h) / 2);
  const pad = Math.max(0, opts.pad);
  const phw = hw + pad;
  const phh = hh + pad;
  const radius = shape.kind === 'rect' && (opts.style === 'solid' || opts.style === 'label')
    ? Math.max(0, Math.min(opts.radius, pad * COVER_RADIUS_PER_PAD, phw, phh))
    : 0;

  const cos = Math.abs(Math.cos(shape.angle));
  const sin = Math.abs(Math.sin(shape.angle));
  const ex = cos * phw + sin * phh + 1;
  const ey = sin * phw + cos * phh + 1;
  const x0 = Math.max(0, Math.floor(shape.cx - ex));
  const y0 = Math.max(0, Math.floor(shape.cy - ey));
  const x1 = Math.min(width, Math.ceil(shape.cx + ex));
  const y1 = Math.min(height, Math.ceil(shape.cy + ey));
  if (x1 <= x0 || y1 <= y0) return null;

  const bw = x1 - x0;
  const alpha = new Float32Array(bw * (y1 - y0));
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const [lx, ly] = toLocal(shape, x + 0.5, y + 0.5);
      let a: number;
      if (touchesShape(shape.kind, lx, ly, hw, hh)) {
        a = 1;
      } else {
        const d = shape.kind === 'ellipse' ? sdEllipse(lx, ly, phw, phh) : sdBox(lx, ly, phw, phh, radius);
        a = Math.min(1, Math.max(0, 0.5 - d));
      }
      alpha[(y - y0) * bw + (x - x0)] = a;
    }
  }
  return { shape, hw, hh, phw, phh, radius, x0, y0, x1, y1, alpha };
}

/** True when the pixel centred at local (lx, ly) overlaps the unpadded shape. */
function touchesShape(kind: Kind, lx: number, ly: number, hw: number, hh: number): boolean {
  if (kind === 'rect') return sdBox(lx, ly, hw, hh, 0) <= TOUCH;
  if (sdEllipse(lx, ly, hw, hh) <= TOUCH) return true;
  // Belt and braces for very thin ellipses, where the distance is approximate.
  for (const ox of [-0.5, 0, 0.5]) {
    for (const oy of [-0.5, 0, 0.5]) {
      if (insideEllipse(lx + ox, ly + oy, hw, hh)) return true;
    }
  }
  return false;
}

// ---------- redaction ----------

/**
 * Redacts `img` in place. Returns the padded shapes with the colour used for
 * solid/label fills, so the caller can draw label text on top.
 */
export function applyRedactions(img: Pixels, shapes: Shape[], opts: Options): FilledShape[] {
  const { width, height, data } = img;
  const geoms = shapes
    .map((s) => measure(s, opts, width, height))
    .filter((g): g is Geometry => g !== null);

  // Mask every covered pixel before touching anything, so no fill can sample
  // pixels that belong to another (possibly overlapping) secret region.
  const mask = new Uint8Array(width * height);
  for (const g of geoms) {
    const bw = g.x1 - g.x0;
    for (let y = g.y0; y < g.y1; y++) {
      for (let x = g.x0; x < g.x1; x++) {
        if (g.alpha[(y - g.y0) * bw + (x - g.x0)] > 0) mask[y * width + x] = 1;
      }
    }
  }

  const isClear = (x: number, y: number) =>
    x >= 0 && y >= 0 && x < width && y < height && mask[y * width + x] === 0;
  const read = (x: number, y: number): RGB => {
    const i = (y * width + x) * 4;
    return [data[i], data[i + 1], data[i + 2]];
  };

  // Sample all clear pixels first; fills only write masked pixels, so the
  // samples never see a fill or a secret.
  const plans = geoms.map((g) => ({ g, ring: sampleRing(g, isClear, read) }));

  return plans.map(({ g, ring }) => {
    const ringMean = mean(ring.all) ?? FALLBACK;
    const style = opts.style;
    const fill: RGB = style === 'solid' || style === 'label' ? (opts.color ?? ringMean) : ringMean;
    const colorAt = makeFiller(g, ring, ringMean, fill, opts);
    const bw = g.x1 - g.x0;
    for (let y = g.y0; y < g.y1; y++) {
      for (let x = g.x0; x < g.x1; x++) {
        const a = g.alpha[(y - g.y0) * bw + (x - g.x0)];
        if (a <= 0) continue;
        const [lx, ly] = toLocal(g.shape, x + 0.5, y + 0.5);
        const c = colorAt(lx, ly);
        const i = (y * width + x) * 4;
        if (a >= 1) {
          data[i] = c[0];
          data[i + 1] = c[1];
          data[i + 2] = c[2];
          data[i + 3] = 255;
        } else {
          // Edge of the padding band only: outside the user's shape.
          data[i] += (c[0] - data[i]) * a;
          data[i + 1] += (c[1] - data[i + 1]) * a;
          data[i + 2] += (c[2] - data[i + 2]) * a;
          data[i + 3] += (255 - data[i + 3]) * a;
        }
      }
    }
    const { kind, cx, cy, angle } = g.shape;
    return { kind, cx, cy, angle, w: g.phw * 2, h: g.phh * 2, fill };
  });
}

function makeFiller(
  g: Geometry,
  ring: Ring,
  ringMean: RGB,
  fill: RGB,
  opts: Options,
): (lx: number, ly: number) => RGB {
  if (opts.style === 'mosaic') {
    const block = Math.max(2, Math.round(opts.block));
    const cells = new Map<number, RGB>();
    return (lx, ly) => {
      const i = Math.floor((lx + g.phw) / block);
      const j = Math.floor((ly + g.phh) / block);
      const key = i * 100003 + j;
      let c = cells.get(key);
      if (!c) {
        c = mosaicCell(g.shape.seed, i, j, ring.all, ringMean);
        cells.set(key, c);
      }
      return c;
    };
  }
  if (opts.style === 'blur') {
    const top = smooth(ring.top, ringMean);
    const bottom = smooth(ring.bottom, ringMean);
    const left = smooth(ring.left, ringMean);
    const right = smooth(ring.right, ringMean);
    const rand = mulberry32(g.shape.seed);
    const at = (profile: RGB[], t: number) =>
      profile[Math.min(profile.length - 1, Math.max(0, Math.floor(t * profile.length)))];
    return (lx, ly) => {
      const u = Math.min(1, Math.max(0, (lx + g.phw) / (2 * g.phw)));
      const v = Math.min(1, Math.max(0, (ly + g.phh) / (2 * g.phh)));
      const vertical = mix(at(top, u), at(bottom, u), v);
      const horizontal = mix(at(left, v), at(right, v), u);
      const c = mix(vertical, horizontal, 0.5);
      const grain = (rand() - 0.5) * 10;
      return [c[0] + grain, c[1] + grain, c[2] + grain];
    };
  }
  return () => fill;
}

/** Looks like a pixelation cell, but is a blend of random surrounding colours. */
function mosaicCell(seed: number, i: number, j: number, ring: RGB[], ringMean: RGB): RGB {
  const rand = mulberry32(seed ^ Math.imul(i + 0x9e37, 0x85ebca6b) ^ Math.imul(j + 0x7f4a, 0xc2b2ae35));
  let c = ringMean;
  if (ring.length > 0) {
    const k = 1 + Math.floor(rand() * 3);
    c = mean(Array.from({ length: k }, () => ring[Math.floor(rand() * ring.length)]))!;
  }
  const jitter = (rand() - 0.5) * 24;
  return [c[0] + jitter, c[1] + jitter, c[2] + jitter];
}

interface Ring {
  all: RGB[];
  top: (RGB | null)[];
  bottom: (RGB | null)[];
  left: (RGB | null)[];
  right: (RGB | null)[];
}

/** Collects clear pixels around the padded shape, plus edge profiles in its local frame. */
function sampleRing(
  g: Geometry,
  isClear: (x: number, y: number) => boolean,
  read: (x: number, y: number) => RGB,
): Ring {
  const s = g.shape;
  const all: RGB[] = [];
  const seen = new Set<number>();
  const side = (points: [number, number][]): RGB | null => {
    const got: RGB[] = [];
    for (const [lx, ly] of points) {
      const [ix, iy] = toImage(s, lx, ly);
      const x = Math.floor(ix);
      const y = Math.floor(iy);
      if (!isClear(x, y)) continue;
      const c = read(x, y);
      got.push(c);
      const key = y * 65536 + x;
      if (!seen.has(key)) {
        seen.add(key);
        all.push(c);
      }
    }
    return mean(got);
  };

  const steps = Array.from({ length: RING }, (_, k) => k + 0.5);
  const nx = Math.max(1, Math.round(g.phw * 2));
  const ny = Math.max(1, Math.round(g.phh * 2));
  const top: (RGB | null)[] = [];
  const bottom: (RGB | null)[] = [];
  for (let i = 0; i < nx; i++) {
    const lx = -g.phw + ((i + 0.5) / nx) * 2 * g.phw;
    top.push(side(steps.map((k) => [lx, -g.phh - k])));
    bottom.push(side(steps.map((k) => [lx, g.phh + k])));
  }
  const left: (RGB | null)[] = [];
  const right: (RGB | null)[] = [];
  for (let j = 0; j < ny; j++) {
    const ly = -g.phh + ((j + 0.5) / ny) * 2 * g.phh;
    left.push(side(steps.map((k) => [-g.phw - k, ly])));
    right.push(side(steps.map((k) => [g.phw + k, ly])));
  }
  return { all, top, bottom, left, right };
}

function mean(colors: RGB[]): RGB | null {
  if (colors.length === 0) return null;
  const s = [0, 0, 0];
  for (const c of colors) {
    s[0] += c[0];
    s[1] += c[1];
    s[2] += c[2];
  }
  return [s[0] / colors.length, s[1] / colors.length, s[2] / colors.length];
}

function mix(a: RGB, b: RGB, t: number): RGB {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}

/** Fills gaps with the fallback colour, then box-blurs the edge profile. */
function smooth(profile: (RGB | null)[], fallback: RGB): RGB[] {
  const filled = profile.map((c) => c ?? fallback);
  const n = filled.length;
  const radius = Math.max(4, Math.round(n / 6));
  const prefix: RGB[] = [[0, 0, 0]];
  for (const c of filled) {
    const p = prefix[prefix.length - 1];
    prefix.push([p[0] + c[0], p[1] + c[1], p[2] + c[2]]);
  }
  return filled.map((_, i) => {
    const a = Math.max(0, i - radius);
    const b = Math.min(n, i + radius + 1);
    const s = prefix[b];
    const t = prefix[a];
    const len = b - a;
    return [(s[0] - t[0]) / len, (s[1] - t[1]) / len, (s[2] - t[2]) / len];
  });
}
