// Irreversible image redaction.
//
// Pixelation and blur are reversible because every output pixel is still a
// function of the secret pixels underneath. Here, every pixel inside a redacted
// rect is computed ONLY from: pixels outside all redacted rects, the user's
// options, and a random seed. The original pixels inside are never read, so
// there is nothing left to reconstruct.

export type Style = 'solid' | 'mosaic' | 'blur' | 'label';

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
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
  /** Corner radius for solid/label. */
  radius: number;
}

export interface Pixels {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

export interface Rect {
  x0: number;
  y0: number;
  x1: number; // exclusive
  y1: number; // exclusive
}

export interface FilledRect extends Rect {
  fill: [number, number, number];
}

type RGB = [number, number, number];

const RING = 8;
const FALLBACK: RGB = [128, 128, 128];

export function normalizeBox(box: Box, pad: number, width: number, height: number): Rect | null {
  const x0 = Math.max(0, Math.floor(Math.min(box.x, box.x + box.w)) - pad);
  const y0 = Math.max(0, Math.floor(Math.min(box.y, box.y + box.h)) - pad);
  const x1 = Math.min(width, Math.ceil(Math.max(box.x, box.x + box.w)) + pad);
  const y1 = Math.min(height, Math.ceil(Math.max(box.y, box.y + box.h)) + pad);
  if (x1 <= x0 || y1 <= y0) return null;
  return { x0, y0, x1, y1 };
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

export function luminance([r, g, b]: RGB): number {
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/**
 * Redacts `img` in place. Returns the padded rects with the colour used for
 * solid/label fills, so the caller can draw label text on top.
 */
export function applyRedactions(img: Pixels, boxes: Box[], opts: Options): FilledRect[] {
  const { width, height, data } = img;
  const pad = Math.max(0, Math.round(opts.pad));
  const items = boxes
    .map((box) => ({ box, rect: normalizeBox(box, pad, width, height) }))
    .filter((it): it is { box: Box; rect: Rect } => it.rect !== null);

  // Mask every rect before touching anything, so no fill can sample pixels
  // that belong to another (possibly overlapping) secret region.
  const mask = new Uint8Array(width * height);
  for (const { rect } of items) {
    for (let y = rect.y0; y < rect.y1; y++) mask.fill(1, y * width + rect.x0, y * width + rect.x1);
  }

  const isClear = (x: number, y: number) =>
    x >= 0 && y >= 0 && x < width && y < height && mask[y * width + x] === 0;
  const read = (x: number, y: number): RGB => {
    const i = (y * width + x) * 4;
    return [data[i], data[i + 1], data[i + 2]];
  };

  // Sample all clear pixels first; fills happen afterwards and only write
  // inside the mask, so later reads stay untouched by earlier fills.
  const plans = items.map(({ box, rect }) => ({ box, rect, ring: sampleRing(rect, isClear, read) }));

  return plans.map(({ box, rect, ring }) => {
    const rand = mulberry32(box.seed);
    const ringMean = mean(ring.all) ?? FALLBACK;
    const write = (x: number, y: number, c: RGB) => {
      const i = (y * width + x) * 4;
      data[i] = c[0];
      data[i + 1] = c[1];
      data[i + 2] = c[2];
      data[i + 3] = 255;
    };

    if (opts.style === 'mosaic') {
      fillMosaic(rect, ring.all, ringMean, Math.max(2, Math.round(opts.block)), rand, write);
      return { ...rect, fill: ringMean };
    }
    if (opts.style === 'blur') {
      fillBlur(rect, ring, ringMean, rand, write);
      return { ...rect, fill: ringMean };
    }
    const fill = opts.color ?? ringMean;
    fillRounded(rect, fill, ringMean, Math.max(0, opts.radius), write);
    return { ...rect, fill };
  });
}

interface Ring {
  all: RGB[];
  top: (RGB | null)[];
  bottom: (RGB | null)[];
  left: (RGB | null)[];
  right: (RGB | null)[];
}

function sampleRing(
  r: Rect,
  isClear: (x: number, y: number) => boolean,
  read: (x: number, y: number) => RGB,
): Ring {
  const all: RGB[] = [];
  const side = (coords: [number, number][]): RGB | null => {
    const got = coords.filter(([x, y]) => isClear(x, y)).map(([x, y]) => read(x, y));
    all.push(...got);
    return mean(got);
  };
  const steps = Array.from({ length: RING }, (_, k) => k + 1);
  const top: (RGB | null)[] = [];
  const bottom: (RGB | null)[] = [];
  for (let x = r.x0; x < r.x1; x++) {
    top.push(side(steps.map((k) => [x, r.y0 - k])));
    bottom.push(side(steps.map((k) => [x, r.y1 - 1 + k])));
  }
  const left: (RGB | null)[] = [];
  const right: (RGB | null)[] = [];
  for (let y = r.y0; y < r.y1; y++) {
    left.push(side(steps.map((k) => [r.x0 - k, y])));
    right.push(side(steps.map((k) => [r.x1 - 1 + k, y])));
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

/** Looks like pixelation, but each cell is a blend of random surrounding colours. */
function fillMosaic(
  r: Rect,
  ring: RGB[],
  ringMean: RGB,
  block: number,
  rand: () => number,
  write: (x: number, y: number, c: RGB) => void,
) {
  for (let cy = r.y0; cy < r.y1; cy += block) {
    for (let cx = r.x0; cx < r.x1; cx += block) {
      let c: RGB = ringMean;
      if (ring.length > 0) {
        const k = 1 + Math.floor(rand() * 3);
        const picks = Array.from({ length: k }, () => ring[Math.floor(rand() * ring.length)]);
        c = mean(picks)!;
      }
      const jitter = (rand() - 0.5) * 24;
      const cell: RGB = [c[0] + jitter, c[1] + jitter, c[2] + jitter];
      for (let y = cy; y < Math.min(cy + block, r.y1); y++) {
        for (let x = cx; x < Math.min(cx + block, r.x1); x++) write(x, y, cell);
      }
    }
  }
}

/** Smooth gradient interpolated from the four outside edges, plus film grain. */
function fillBlur(
  r: Rect,
  ring: Ring,
  ringMean: RGB,
  rand: () => number,
  write: (x: number, y: number, c: RGB) => void,
) {
  const w = r.x1 - r.x0;
  const h = r.y1 - r.y0;
  const top = smooth(ring.top, ringMean);
  const bottom = smooth(ring.bottom, ringMean);
  const left = smooth(ring.left, ringMean);
  const right = smooth(ring.right, ringMean);
  for (let j = 0; j < h; j++) {
    const v = (j + 0.5) / h;
    for (let i = 0; i < w; i++) {
      const u = (i + 0.5) / w;
      const vertical = mix(top[i], bottom[i], v);
      const horizontal = mix(left[j], right[j], u);
      const c = mix(vertical, horizontal, 0.5);
      const grain = (rand() - 0.5) * 10;
      write(r.x0 + i, r.y0 + j, [c[0] + grain, c[1] + grain, c[2] + grain]);
    }
  }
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

/**
 * Solid fill with anti-aliased rounded corners. Pixels outside the rounded
 * shape get the surrounding colour, never the original pixel.
 */
function fillRounded(
  r: Rect,
  fill: RGB,
  outside: RGB,
  radius: number,
  write: (x: number, y: number, c: RGB) => void,
) {
  const w = r.x1 - r.x0;
  const h = r.y1 - r.y0;
  const rad = Math.min(radius, w / 2, h / 2);
  for (let j = 0; j < h; j++) {
    for (let i = 0; i < w; i++) {
      const px = i + 0.5;
      const py = j + 0.5;
      const cx = px < rad ? rad : px > w - rad ? w - rad : px;
      const cy = py < rad ? rad : py > h - rad ? h - rad : py;
      const d = Math.hypot(px - cx, py - cy);
      const coverage = rad === 0 ? 1 : Math.min(1, Math.max(0, rad - d + 0.5));
      write(r.x0 + i, r.y0 + j, coverage === 1 ? fill : mix(outside, fill, coverage));
    }
  }
}
