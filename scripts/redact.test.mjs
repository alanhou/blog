import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyRedactions, normalizeBox } from '../src/lib/redact.ts';

const W = 64;
const H = 48;
const STYLES = ['solid', 'mosaic', 'blur', 'label'];

function makeImage(fillByte) {
  const data = new Uint8ClampedArray(W * H * 4);
  for (let i = 0; i < data.length; i++) data[i] = fillByte(i);
  return { data, width: W, height: H };
}

function opts(style, extra = {}) {
  return { style, color: null, block: 6, pad: 2, radius: 6, ...extra };
}

/** Same pixels outside the rects, different random pixels inside them. */
function pairDifferingInside(rects) {
  const base = makeImage((i) => (i * 37) % 251);
  const other = { ...base, data: new Uint8ClampedArray(base.data) };
  let s = 12345;
  for (const r of rects) {
    for (let y = r.y0; y < r.y1; y++) {
      for (let x = r.x0; x < r.x1; x++) {
        for (let c = 0; c < 4; c++) {
          s = (s * 1103515245 + 12345) >>> 0;
          other.data[(y * W + x) * 4 + c] = s >>> 24;
        }
      }
    }
  }
  return [base, other];
}

for (const style of STYLES) {
  test(`${style}: output does not depend on the pixels being hidden`, () => {
    const boxes = [
      { x: 10, y: 8, w: 20, h: 12, seed: 7 },
      { x: 30, y: 8, w: 15, h: 30, seed: 9 }, // touches the first box
    ];
    const rects = boxes.map((b) => normalizeBox(b, 2, W, H));
    const [a, b] = pairDifferingInside(rects);
    applyRedactions(a, boxes, opts(style));
    applyRedactions(b, boxes, opts(style));
    assert.deepEqual(a.data, b.data);
  });

  test(`${style}: pixels outside the padded rects are untouched`, () => {
    const img = makeImage((i) => (i * 13) % 256);
    const before = new Uint8ClampedArray(img.data);
    const box = { x: 20, y: 10, w: 10, h: 10, seed: 1 };
    const r = normalizeBox(box, 2, W, H);
    applyRedactions(img, [box], opts(style));
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        if (x >= r.x0 && x < r.x1 && y >= r.y0 && y < r.y1) continue;
        const i = (y * W + x) * 4;
        assert.deepEqual(img.data.subarray(i, i + 4), before.subarray(i, i + 4), `pixel ${x},${y}`);
      }
    }
  });

  test(`${style}: redacted pixels are fully opaque`, () => {
    const img = makeImage((i) => (i % 4 === 3 ? 0 : 200)); // fully transparent image
    const box = { x: 5, y: 5, w: 20, h: 20, seed: 3 };
    const r = normalizeBox(box, 2, W, H);
    applyRedactions(img, [box], opts(style));
    for (let y = r.y0; y < r.y1; y++) {
      for (let x = r.x0; x < r.x1; x++) assert.equal(img.data[(y * W + x) * 4 + 3], 255);
    }
  });
}

test('a box covering the whole image still redacts (no surrounding pixels)', () => {
  const [a, b] = pairDifferingInside([{ x0: 0, y0: 0, x1: W, y1: H }]);
  const boxes = [{ x: 0, y: 0, w: W, h: H, seed: 2 }];
  applyRedactions(a, boxes, opts('blur'));
  applyRedactions(b, boxes, opts('blur'));
  assert.deepEqual(a.data, b.data);
});

test('boxes are clamped to the image and empty boxes are dropped', () => {
  assert.deepEqual(normalizeBox({ x: -5, y: -5, w: 10, h: 10, seed: 0 }, 2, W, H), { x0: 0, y0: 0, x1: 7, y1: 7 });
  assert.deepEqual(normalizeBox({ x: 30, y: 20, w: -10, h: -5, seed: 0 }, 0, W, H), { x0: 20, y0: 15, x1: 30, y1: 20 });
  assert.equal(normalizeBox({ x: W + 10, y: 0, w: 5, h: 5, seed: 0 }, 2, W, H), null);
});

test('an explicit colour is used for solid fills', () => {
  const img = makeImage(() => 100);
  const [rect] = applyRedactions(img, [{ x: 10, y: 10, w: 20, h: 20, seed: 0 }], opts('solid', { color: [10, 20, 30], radius: 0 }));
  assert.deepEqual(rect.fill, [10, 20, 30]);
  const i = (15 * W + 15) * 4;
  assert.deepEqual([...img.data.subarray(i, i + 4)], [10, 20, 30, 255]);
});
