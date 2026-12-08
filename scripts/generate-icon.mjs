/**
 * Renders the Marketplace icon (media/icon.png, 256×256 RGBA) with no
 * dependencies: every shape is sampled 4×4 times per pixel for anti-aliasing
 * and the image is written by a minimal PNG encoder (node:zlib + CRC32).
 *
 *   node scripts/generate-icon.mjs [output.png]
 */
import { Buffer } from 'node:buffer';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const SIZE = 256;
const SAMPLES = 4;
const CURVE_STEPS = 32;

const DEFAULT_OUTPUT = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'media', 'icon.png');

const PALETTE = {
  backgroundTop: hex('#5634c4'),
  backgroundBottom: hex('#24184f'),
  glow: hex('#8f6cff'),
  shieldTop: hex('#ffffff'),
  shieldBottom: hex('#e4dcff'),
  shadow: hex('#0d0820'),
};

const BACKGROUND = { x: 0, y: 0, width: SIZE, height: SIZE, radius: 56 };
const SHIELD_ROUNDING = 9;
const SHADOW = { offsetY: 7, blurRadius: 9, passes: 3, opacity: 0.45 };

function hex(value) {
  const n = Number.parseInt(value.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function mix(a, b, amount) {
  return [a[0] + (b[0] - a[0]) * amount, a[1] + (b[1] - a[1]) * amount, a[2] + (b[2] - a[2]) * amount];
}

function clamp01(value) {
  return Math.min(1, Math.max(0, value));
}

function smoothstep(value) {
  const x = clamp01(value);
  return x * x * (3 - 2 * x);
}

function cubic(p0, p1, p2, p3, steps = CURVE_STEPS) {
  const points = [];
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const u = 1 - t;
    const a = u * u * u;
    const b = 3 * u * u * t;
    const c = 3 * u * t * t;
    const d = t * t * t;
    points.push([
      a * p0[0] + b * p1[0] + c * p2[0] + d * p3[0],
      a * p0[1] + b * p1[1] + c * p2[1] + d * p3[1],
    ]);
  }
  return points;
}

function quadratic(p0, control, p2, steps = CURVE_STEPS) {
  const points = [];
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const u = 1 - t;
    points.push([
      u * u * p0[0] + 2 * u * t * control[0] + t * t * p2[0],
      u * u * p0[1] + 2 * u * t * control[1] + t * t * p2[1],
    ]);
  }
  return points;
}

function boundsOf(polygon, margin = 0) {
  const xs = polygon.map((p) => p[0]);
  const ys = polygon.map((p) => p[1]);
  return {
    minX: Math.min(...xs) - margin,
    minY: Math.min(...ys) - margin,
    maxX: Math.max(...xs) + margin,
    maxY: Math.max(...ys) + margin,
  };
}

/**
 * Shield outline: a crest at the top centre, gently concave shoulders,
 * straight flanks and a soft point at the bottom. Built as the right half
 * and mirrored around the vertical centre line.
 */
function shieldPolygon(cx, top) {
  const crest = [cx, top];
  const shoulder = [cx + 62, top + 21];
  const flankEnd = [cx + 62, top + 78];
  const tip = [cx, top + 168];
  const right = [
    crest,
    ...cubic(crest, [cx + 22, top + 13], [cx + 42, top + 20], shoulder),
    flankEnd,
    ...cubic(flankEnd, [cx + 62, top + 124], [cx + 36, top + 154], tip),
  ];
  const left = right
    .slice(1, -1)
    .reverse()
    .map(([x, y]) => [2 * cx - x, y]);
  return [...right, ...left];
}

/** Four-pointed sparkle whose sides curve inwards; `plumpness` widens the waist. */
function sparklePolygon(cx, cy, radius, plumpness = 0.1) {
  const k = radius * plumpness;
  const tips = [
    [cx, cy - radius],
    [cx + radius, cy],
    [cx, cy + radius],
    [cx - radius, cy],
  ];
  const controls = [
    [cx + k, cy - k],
    [cx + k, cy + k],
    [cx - k, cy + k],
    [cx - k, cy - k],
  ];
  const points = [];
  for (let i = 0; i < 4; i++) {
    points.push(...quadratic(tips[i], controls[i], tips[(i + 1) % 4]));
  }
  return points;
}

function polygonContains(polygon, x, y) {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [xi, yi] = polygon[i];
    const [xj, yj] = polygon[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

function distanceToPolygonSquared(polygon, x, y) {
  let best = Infinity;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [ax, ay] = polygon[j];
    const [bx, by] = polygon[i];
    const dx = bx - ax;
    const dy = by - ay;
    const lengthSquared = dx * dx + dy * dy;
    const t = lengthSquared === 0 ? 0 : clamp01(((x - ax) * dx + (y - ay) * dy) / lengthSquared);
    const ex = ax + t * dx - x;
    const ey = ay + t * dy - y;
    best = Math.min(best, ex * ex + ey * ey);
  }
  return best;
}

function withinBounds(bounds, x, y) {
  return x >= bounds.minX && x <= bounds.maxX && y >= bounds.minY && y <= bounds.maxY;
}

/** Polygon grown by `radius`, which rounds every corner (Minkowski sum with a disc). */
function roundedPolygonShape(polygon, radius) {
  const bounds = boundsOf(polygon, radius);
  const radiusSquared = radius * radius;
  return {
    bounds,
    contains: (x, y) =>
      withinBounds(bounds, x, y) &&
      (polygonContains(polygon, x, y) || distanceToPolygonSquared(polygon, x, y) <= radiusSquared),
  };
}

function polygonShape(polygon) {
  const bounds = boundsOf(polygon);
  return { bounds, contains: (x, y) => withinBounds(bounds, x, y) && polygonContains(polygon, x, y) };
}

function roundedRectShape({ x, y, width, height, radius }) {
  const cx = x + width / 2;
  const cy = y + height / 2;
  const innerHalfWidth = width / 2 - radius;
  const innerHalfHeight = height / 2 - radius;
  return {
    bounds: { minX: x, minY: y, maxX: x + width, maxY: y + height },
    contains: (px, py) => {
      const qx = Math.max(Math.abs(px - cx) - innerHalfWidth, 0);
      const qy = Math.max(Math.abs(py - cy) - innerHalfHeight, 0);
      return Math.abs(px - cx) <= width / 2 && Math.abs(py - cy) <= height / 2 && qx * qx + qy * qy <= radius * radius;
    },
  };
}

function unionShape(...shapes) {
  return {
    bounds: {
      minX: Math.min(...shapes.map((s) => s.bounds.minX)),
      minY: Math.min(...shapes.map((s) => s.bounds.minY)),
      maxX: Math.max(...shapes.map((s) => s.bounds.maxX)),
      maxY: Math.max(...shapes.map((s) => s.bounds.maxY)),
    },
    contains: (x, y) => shapes.some((s) => s.contains(x, y)),
  };
}

/** Fraction of each pixel covered by `shape`, estimated with SAMPLES×SAMPLES sub-pixel samples. */
function rasterize(shape) {
  const coverage = new Float32Array(SIZE * SIZE);
  const { minX, minY, maxX, maxY } = shape.bounds;
  const startX = Math.max(0, Math.floor(minX));
  const endX = Math.min(SIZE, Math.ceil(maxX));
  const startY = Math.max(0, Math.floor(minY));
  const endY = Math.min(SIZE, Math.ceil(maxY));
  const step = 1 / SAMPLES;
  for (let py = startY; py < endY; py++) {
    for (let px = startX; px < endX; px++) {
      let hits = 0;
      for (let sy = 0; sy < SAMPLES; sy++) {
        for (let sx = 0; sx < SAMPLES; sx++) {
          if (shape.contains(px + (sx + 0.5) * step, py + (sy + 0.5) * step)) {
            hits++;
          }
        }
      }
      coverage[py * SIZE + px] = hits / (SAMPLES * SAMPLES);
    }
  }
  return coverage;
}

function shift(mask, offsetY) {
  const shifted = new Float32Array(mask.length);
  for (let y = 0; y < SIZE; y++) {
    const sourceY = y - offsetY;
    if (sourceY >= 0 && sourceY < SIZE) {
      shifted.set(mask.subarray(sourceY * SIZE, (sourceY + 1) * SIZE), y * SIZE);
    }
  }
  return shifted;
}

function boxBlurPass(mask, radius, horizontal) {
  const blurred = new Float32Array(mask.length);
  const window = 2 * radius + 1;
  for (let line = 0; line < SIZE; line++) {
    const at = (i) => (horizontal ? line * SIZE + i : i * SIZE + line);
    let sum = 0;
    for (let i = -radius; i <= radius; i++) {
      sum += i >= 0 && i < SIZE ? mask[at(i)] : 0;
    }
    for (let i = 0; i < SIZE; i++) {
      blurred[at(i)] = sum / window;
      const leaving = i - radius;
      const entering = i + radius + 1;
      sum += (entering < SIZE ? mask[at(entering)] : 0) - (leaving >= 0 ? mask[at(leaving)] : 0);
    }
  }
  return blurred;
}

/** Repeated box blurs approximate a Gaussian blur. */
function blur(mask, radius, passes) {
  let result = mask;
  for (let i = 0; i < passes; i++) {
    result = boxBlurPass(boxBlurPass(result, radius, true), radius, false);
  }
  return result;
}

function backgroundColor(x, y) {
  const vertical = mix(PALETTE.backgroundTop, PALETTE.backgroundBottom, smoothstep(y / SIZE));
  const distance = Math.hypot(x - SIZE * 0.3, y - SIZE * 0.08) / SIZE;
  const glow = 0.28 * (1 - smoothstep(distance / 0.75));
  return mix(vertical, PALETTE.glow, glow);
}

function shieldColor(y, top, height) {
  return mix(PALETTE.shieldTop, PALETTE.shieldBottom, clamp01((y - top) / height));
}

function renderIcon() {
  const shieldTop = 46;
  const shieldCore = shieldPolygon(SIZE / 2, shieldTop);
  const shieldBounds = boundsOf(shieldCore, SHIELD_ROUNDING);
  const background = rasterize(roundedRectShape(BACKGROUND));
  const shield = rasterize(roundedPolygonShape(shieldCore, SHIELD_ROUNDING));
  const sparkles = rasterize(
    unionShape(polygonShape(sparklePolygon(121, 128, 47, 0.11)), polygonShape(sparklePolygon(162, 84, 17, 0.12))),
  );
  const shadow = blur(shift(shield, SHADOW.offsetY), SHADOW.blurRadius, SHADOW.passes);

  const pixels = Buffer.alloc(SIZE * SIZE * 4);
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      const i = y * SIZE + x;
      let color = backgroundColor(x + 0.5, y + 0.5);
      color = mix(color, PALETTE.shadow, shadow[i] * SHADOW.opacity);
      const shieldAlpha = shield[i] * (1 - sparkles[i]);
      color = mix(color, shieldColor(y + 0.5, shieldBounds.minY, shieldBounds.maxY - shieldBounds.minY), shieldAlpha);
      pixels[i * 4] = Math.round(color[0]);
      pixels[i * 4 + 1] = Math.round(color[1]);
      pixels[i * 4 + 2] = Math.round(color[2]);
      pixels[i * 4 + 3] = Math.round(background[i] * 255);
    }
  }
  return pixels;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const typeAndData = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typeAndData));
  return Buffer.concat([length, typeAndData, crc]);
}

/** Encodes straight (non-premultiplied) RGBA pixels as an 8-bit truecolour-with-alpha PNG. */
function encodePng(width, height, rgba) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  const stride = width * 4;
  const scanlines = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    rgba.copy(scanlines, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(scanlines, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

const output = resolve(process.argv[2] ?? DEFAULT_OUTPUT);
mkdirSync(dirname(output), { recursive: true });
writeFileSync(output, encodePng(SIZE, SIZE, renderIcon()));
process.stdout.write(`Wrote ${output} (${SIZE}×${SIZE})\n`);
