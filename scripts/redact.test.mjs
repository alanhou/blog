import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyRedactions, toLocal } from '../src/lib/redact.ts';

const W = 96;
const H = 72;
const STYLES = ['solid', 'mosaic', 'blur', 'label'];
const KINDS = ['rect', 'ellipse'];
const ANGLES = [0, Math.PI / 6, Math.PI / 2, 2.4];

function makeImage(fillByte) {
  const data = new Uint8ClampedArray(W * H * 4);
  for (let i = 0; i < data.length; i++) data[i] = fillByte(i);
  return { data, width: W, height: H };
}

function opts(style, extra = {}) {
  return { style, color: null, block: 6, pad: 2, radius: 6, ...extra };
}

/** Exact containment of a local point, independent of the code under test. */
function inside(shape, x, y) {
  const [lx, ly] = toLocal(shape, x, y);
  const a = Math.abs(shape.w) / 2;
  const b = Math.abs(shape.h) / 2;
  if (shape.kind === 'rect') return Math.abs(lx) <= a && Math.abs(ly) <= b;
  return (lx / a) ** 2 + (ly / b) ** 2 <= 1;
}

/** A pixel is secret if any point of a 5×5 grid across its square is inside the shape. */
function isSecret(shapes, px, py) {
  for (let i = 0; i <= 4; i++) {
    for (let j = 0; j <= 4; j++) {
      if (shapes.some((s) => inside(s, px + i / 4, py + j / 4))) return true;
    }
  }
  return false;
}

/** Same pixels everywhere except the secret ones, which are random in the copy. */
function pairDifferingInside(shapes) {
  const base = makeImage((i) => (i * 37) % 251);
  const other = { ...base, data: new Uint8ClampedArray(base.data) };
  let s = 12345;
  let secretCount = 0;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if (!isSecret(shapes, x, y)) continue;
      secretCount++;
      for (let c = 0; c < 4; c++) {
        s = (s * 1103515245 + 12345) >>> 0;
        other.data[(y * W + x) * 4 + c] = s >>> 24;
      }
    }
  }
  assert.ok(secretCount > 0, 'test shapes must cover some pixels');
  return [base, other];
}

for (const style of STYLES) {
  for (const kind of KINDS) {
    for (const angle of ANGLES) {
      const deg = Math.round((angle * 180) / Math.PI);
      test(`${style}/${kind}/${deg}°: output does not depend on the pixels being hidden`, () => {
        const shapes = [
          { kind, cx: 30, cy: 24, w: 30, h: 14, angle, seed: 7 },
          { kind, cx: 52, cy: 40, w: 22, h: 34, angle: -angle, seed: 9 }, // overlaps the first
        ];
        for (const pad of [0, 2, 5]) {
          const [a, b] = pairDifferingInside(shapes);
          applyRedactions(a, shapes, opts(style, { pad }));
          applyRedactions(b, shapes, opts(style, { pad }));
          assert.deepEqual(a.data, b.data, `pad ${pad}`);
        }
      });
    }

    test(`${style}/${kind}: pixels far outside the padded shape are untouched`, () => {
      const img = makeImage((i) => (i * 13) % 256);
      const before = new Uint8ClampedArray(img.data);
      const shape = { kind, cx: 40, cy: 30, w: 20, h: 12, angle: 0.5, seed: 1 };
      const pad = 2;
      applyRedactions(img, [shape], opts(style, { pad }));
      const grown = { ...shape, w: shape.w + 2 * pad + 3, h: shape.h + 2 * pad + 3 };
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          if (isSecret([grown], x, y)) continue;
          const i = (y * W + x) * 4;
          assert.deepEqual(img.data.subarray(i, i + 4), before.subarray(i, i + 4), `pixel ${x},${y}`);
        }
      }
    });

    test(`${style}/${kind}: hidden pixels are fully opaque`, () => {
      const img = makeImage((i) => (i % 4 === 3 ? 0 : 200)); // fully transparent image
      const shape = { kind, cx: 30, cy: 30, w: 24, h: 18, angle: 1, seed: 3 };
      applyRedactions(img, [shape], opts(style, { pad: 0 }));
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          if (isSecret([shape], x, y)) assert.equal(img.data[(y * W + x) * 4 + 3], 255, `pixel ${x},${y}`);
        }
      }
    });
  }
}

test('very thin rotated shapes are still fully hidden', () => {
  for (const kind of KINDS) {
    for (const h of [0.4, 1, 2]) {
      const shapes = [{ kind, cx: 48, cy: 36, w: 60, h, angle: 0.37, seed: 5 }];
      const [a, b] = pairDifferingInside(shapes);
      applyRedactions(a, shapes, opts('solid', { pad: 0 }));
      applyRedactions(b, shapes, opts('solid', { pad: 0 }));
      assert.deepEqual(a.data, b.data, `${kind} h=${h}`);
    }
  }
});

test('large corner radius never uncovers the corners of the selection', () => {
  const shapes = [{ kind: 'rect', cx: 48, cy: 36, w: 40, h: 30, angle: 0.2, seed: 1 }];
  const [a, b] = pairDifferingInside(shapes);
  applyRedactions(a, shapes, opts('solid', { pad: 1, radius: 30 }));
  applyRedactions(b, shapes, opts('solid', { pad: 1, radius: 30 }));
  assert.deepEqual(a.data, b.data);
});

test('a shape covering the whole image still redacts (no surrounding pixels)', () => {
  const shapes = [{ kind: 'rect', cx: W / 2, cy: H / 2, w: W, h: H, angle: 0, seed: 2 }];
  const [a, b] = pairDifferingInside(shapes);
  applyRedactions(a, shapes, opts('blur'));
  applyRedactions(b, shapes, opts('blur'));
  assert.deepEqual(a.data, b.data);
});

test('shapes outside the image are ignored', () => {
  const img = makeImage(() => 50);
  const before = new Uint8ClampedArray(img.data);
  const out = applyRedactions(img, [{ kind: 'ellipse', cx: W + 50, cy: -50, w: 10, h: 10, angle: 0, seed: 0 }], opts('solid'));
  assert.equal(out.length, 0);
  assert.deepEqual(img.data, before);
});

test('an explicit colour is used for solid fills', () => {
  const img = makeImage(() => 100);
  const [shape] = applyRedactions(img, [{ kind: 'rect', cx: 20, cy: 20, w: 20, h: 20, angle: 0, seed: 0 }], opts('solid', { color: [10, 20, 30], radius: 0 }));
  assert.deepEqual(shape.fill, [10, 20, 30]);
  const i = (20 * W + 20) * 4;
  assert.deepEqual([...img.data.subarray(i, i + 4)], [10, 20, 30, 255]);
});
