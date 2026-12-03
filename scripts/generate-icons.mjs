#!/usr/bin/env node
/**
 * Zero-dependency PNG + SVG icon generator for Alfredo's Collection ("Millennium Vault").
 * Uses native Node.js zlib.deflateSync + CRC32 to emit valid RGBA PNG files
 * at 180x180 (iOS apple-touch-icon), 192x192, and 512x512, plus favicon.svg.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const OUT_DIR = path.resolve(__dirname, '..', 'public', 'icons');

// --- CRC32 Table for PNG chunks ---
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodePNG(width, height, rgba) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type: RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0; // filter type None
    rgba.copy(raw, rowStart + 1, y * stride, (y + 1) * stride);
  }

  const compressed = zlib.deflateSync(raw, { level: 9 });

  return Buffer.concat([
    signature,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', compressed),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

// --- Signed Distance Field & Vector Math Helpers ---
function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function smoothstep(edge0, edge1, x) {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

function sdRoundedRect(px, py, bx, by, r) {
  const qx = Math.abs(px) - bx + r;
  const qy = Math.abs(py) - by + r;
  const outDist = Math.hypot(Math.max(qx, 0), Math.max(qy, 0));
  const inDist = Math.min(Math.max(qx, qy), 0);
  return outDist + inDist - r;
}

function sdSegment(px, py, ax, ay, bx, by) {
  const pax = px - ax;
  const pay = py - ay;
  const bax = bx - ax;
  const bay = by - ay;
  const denom = bax * bax + bay * bay || 1e-9;
  const h = clamp((pax * bax + pay * bay) / denom, 0, 1);
  return Math.hypot(pax - bax * h, pay - bay * h);
}

function sdHexagon(px, py, r) {
  // Pointy-top regular hexagon centered at origin
  const kx = -0.866025404;
  const ky = 0.5;
  const kz = 0.577350269;
  let x = Math.abs(px);
  let y = Math.abs(py);
  // Swap to make pointy top
  const tx = y;
  const ty = x;
  x = tx;
  y = ty;
  const dot = 2 * Math.min(kx * x + ky * y, 0);
  x -= dot * kx;
  y -= dot * ky;
  x -= clamp(x, -kz * r, kz * r);
  y -= r;
  return Math.hypot(x, y) * Math.sign(y);
}

function sdTriangle(px, py, ax, ay, bx, by, cx, cy) {
  const e0x = bx - ax, e0y = by - ay;
  const e1x = cx - bx, e1y = cy - by;
  const e2x = ax - cx, e2y = ay - cy;

  const v0x = px - ax, v0y = py - ay;
  const v1x = px - bx, v1y = py - by;
  const v2x = px - cx, v2y = py - cy;

  const t0 = clamp((v0x * e0x + v0y * e0y) / (e0x * e0x + e0y * e0y), 0, 1);
  const t1 = clamp((v1x * e1x + v1y * e1y) / (e1x * e1x + e1y * e1y), 0, 1);
  const t2 = clamp((v2x * e2x + v2y * e2y) / (e2x * e2x + e2y * e2y), 0, 1);

  const pq0x = v0x - e0x * t0, pq0y = v0y - e0y * t0;
  const pq1x = v1x - e1x * t1, pq1y = v1y - e1y * t1;
  const pq2x = v2x - e2x * t2, pq2y = v2y - e2y * t2;

  const s = Math.sign(e0x * e2y - e0y * e2x);

  const d0 = pq0x * pq0x + pq0y * pq0y;
  const d1 = pq1x * pq1x + pq1y * pq1y;
  const d2 = pq2x * pq2x + pq2y * pq2y;

  const c0 = s * (v0x * e0y - v0y * e0x);
  const c1 = s * (v1x * e1y - v1y * e1x);
  const c2 = s * (v2x * e2y - v2y * e2x);

  const minD = Math.min(d0, d1, d2);
  const minC = Math.min(c0, c1, c2);
  return -Math.sqrt(minD) * Math.sign(minC);
}

function blendOver(dst, sr, sg, sb, sa) {
  const a = clamp(sa, 0, 1);
  dst[0] = dst[0] * (1 - a) + sr * a;
  dst[1] = dst[1] * (1 - a) + sg * a;
  dst[2] = dst[2] * (1 - a) + sb * a;
}

function goldGradient(nx, ny) {
  // Metallic Millennium gold sheen diagonal from top-left bright gold to bottom-right warm bronze
  const t = clamp(0.5 + (nx * 0.45 + ny * 0.55), 0, 1);
  const spec = Math.exp(-Math.pow((nx + ny + 0.35) * 2.2, 2)) * 0.35;
  let r, g, b;
  if (t < 0.5) {
    const u = t * 2;
    r = lerp(252, 230, u);
    g = lerp(224, 184, u);
    b = lerp(136, 76, u);
  } else {
    const u = (t - 0.5) * 2;
    r = lerp(230, 174, u);
    g = lerp(184, 122, u);
    b = lerp(76, 36, u);
  }
  r = clamp(r + spec * 45, 0, 255);
  g = clamp(g + spec * 40, 0, 255);
  b = clamp(b + spec * 25, 0, 255);
  return [r, g, b];
}

/**
 * Evaluates color at normalized icon coordinate (nx, ny) in [-1, 1] x [-1, 1].
 */
function sampleIcon(nx, ny, pxScale) {
  const aa = pxScale * 1.15;

  // 1. Dark obsidian background (#090b10) with subtle radial glow
  const rCenter = Math.hypot(nx, ny + 0.04);
  const bgGlow = Math.exp(-rCenter * rCenter * 2.3);
  const goldAmbient = Math.exp(-rCenter * rCenter * 5.2) * 0.22;

  const col = [
    lerp(9, 24, bgGlow) + goldAmbient * 185,
    lerp(11, 29, bgGlow) + goldAmbient * 135,
    lerp(16, 46, bgGlow) + goldAmbient * 55,
  ];

  // Subtle concentric vault rings in background
  const ring1 = Math.abs(rCenter - 0.84);
  if (ring1 < 0.014) {
    const a = (1 - smoothstep(0.002, 0.012, ring1)) * 0.14;
    blendOver(col, 230, 184, 76, a);
  }

  // 2. Outer Hexagonal Millennium Gold Frame
  const dHex = sdHexagon(nx, ny, 0.72);
  const hexStroke = Math.abs(dHex) - 0.028;
  if (hexStroke < aa) {
    const [gr, gg, gb] = goldGradient(nx, ny);
    const alpha = 1 - smoothstep(-aa, aa, hexStroke);
    blendOver(col, gr, gg, gb, alpha);
  }

  // Soft gold inner bevel hexagon
  const dHexInner = sdHexagon(nx, ny, 0.65);
  const hexInnerStroke = Math.abs(dHexInner) - 0.007;
  if (hexInnerStroke < aa) {
    const alpha = (1 - smoothstep(-aa, aa, hexInnerStroke)) * 0.42;
    blendOver(col, 245, 208, 111, alpha);
  }

  // Dark vault interior fill inside inner hexagon
  if (dHexInner < aa) {
    const insideAlpha = (1 - smoothstep(-aa, aa, dHexInner)) * 0.55;
    const innerGlow = Math.exp(-Math.hypot(nx, ny + 0.02) * 2.5);
    blendOver(col, 13 + innerGlow * 22, 16 + innerGlow * 22, 26 + innerGlow * 32, insideAlpha);
  }

  // 3. Stylized Yu-Gi-Oh! Card Silhouette (center, 59:86 ratio)
  const cardW = 0.34;
  const cardH = 0.49;
  const dCard = sdRoundedRect(nx, ny, cardW, cardH, 0.042);

  // Drop shadow behind card
  const dCardShadow = sdRoundedRect(nx, ny - 0.025, cardW + 0.01, cardH + 0.01, 0.05);
  if (dCardShadow < 0.09) {
    const sh = (1 - smoothstep(-0.02, 0.09, dCardShadow)) * 0.55;
    blendOver(col, 3, 4, 8, sh);
  }

  // Card dark obsidian-navy body
  if (dCard < aa) {
    const a = 1 - smoothstep(-aa, aa, dCard);
    const cardGrad = clamp((ny + cardH) / (2 * cardH), 0, 1);
    const cr = lerp(26, 14, cardGrad);
    const cg = lerp(31, 17, cardGrad);
    const cb = lerp(48, 28, cardGrad);
    blendOver(col, cr, cg, cb, a);
  }

  // Card gold outer border
  const dCardBorder = Math.abs(dCard) - 0.017;
  if (dCardBorder < aa) {
    const [gr, gg, gb] = goldGradient(nx * 1.2, ny * 1.1);
    const a = 1 - smoothstep(-aa, aa, dCardBorder);
    blendOver(col, gr, gg, gb, a);
  }

  // Card inner artwork box & text lines
  const artY = -0.075;
  const dArtBox = sdRoundedRect(nx, ny - artY, 0.255, 0.24, 0.022);
  if (dArtBox < aa) {
    const a = 1 - smoothstep(-aa, aa, dArtBox);
    const artGlow = Math.exp(-Math.hypot(nx, ny - artY) * 3.2);
    blendOver(
      col,
      lerp(18, 56, artGlow),
      lerp(20, 44, artGlow),
      lerp(34, 24, artGlow),
      a
    );
  }
  const dArtBorder = Math.abs(dArtBox) - 0.008;
  if (dArtBorder < aa) {
    const a = (1 - smoothstep(-aa, aa, dArtBorder)) * 0.78;
    blendOver(col, 235, 192, 86, a);
  }

  // Card bottom effect box (Millennium Vault subtle bar)
  const dTextBox = sdRoundedRect(nx, ny - 0.305, 0.255, 0.095, 0.016);
  if (dTextBox < aa) {
    const a = (1 - smoothstep(-aa, aa, dTextBox)) * 0.7;
    blendOver(col, 14, 17, 27, a);
  }
  const dTextBorder = Math.abs(dTextBox) - 0.006;
  if (dTextBorder < aa) {
    const a = (1 - smoothstep(-aa, aa, dTextBorder)) * 0.55;
    blendOver(col, 214, 168, 66, a);
  }
  // Two crisp gold accent bars inside effect box
  const dBar1 = sdRoundedRect(nx, ny - 0.28, 0.175, 0.012, 0.006);
  if (dBar1 < aa) {
    blendOver(col, 230, 184, 76, (1 - smoothstep(-aa, aa, dBar1)) * 0.75);
  }
  const dBar2 = sdRoundedRect(nx, ny - 0.33, 0.115, 0.011, 0.005);
  if (dBar2 < aa) {
    blendOver(col, 230, 184, 76, (1 - smoothstep(-aa, aa, dBar2)) * 0.48);
  }

  // 4. Inverted Millennium Pyramid + Glowing Millennium Eye inside artwork box
  const pyTop = artY - 0.155;
  const pyBot = artY + 0.175;
  const pyHalfW = 0.195;
  const dTri = sdTriangle(nx, ny, -pyHalfW, pyTop, pyHalfW, pyTop, 0, pyBot);

  if (dTri < aa) {
    const [gr, gg, gb] = goldGradient(nx * 1.4, (ny - artY) * 1.6);
    const a = 1 - smoothstep(-aa, aa, dTri);
    // Subtle dark-gold gradient inside pyramid so Eye pops
    const darkMix = 0.24;
    blendOver(col, gr * (1 - darkMix) + 32 * darkMix, gg * (1 - darkMix) + 22 * darkMix, gb * (1 - darkMix) + 8 * darkMix, a);
  }
  const dTriStroke = Math.abs(dTri) - 0.013;
  if (dTriStroke < aa) {
    const [gr, gg, gb] = goldGradient(nx * 1.4, ny * 1.2);
    blendOver(col, Math.min(255, gr + 16), Math.min(255, gg + 14), Math.min(255, gb + 12), 1 - smoothstep(-aa, aa, dTriStroke));
  }

  // Millennium Eye centered inside the inverted pyramid
  const eyeY = artY - 0.045;
  const ex = nx;
  const ey = ny - eyeY;
  // Almond shape from intersection of two circles
  const eyeR = 0.145;
  const eyeOff = 0.095;
  const dEyeUpper = Math.hypot(ex, ey + eyeOff) - eyeR;
  const dEyeLower = Math.hypot(ex, ey - eyeOff) - eyeR;
  const dEye = Math.max(dEyeUpper, dEyeLower);

  // Dark recess inside eye
  if (dEye < aa) {
    const a = 1 - smoothstep(-aa, aa, dEye);
    blendOver(col, 10, 12, 20, a * 0.94);
  }
  // Eye outline
  const dEyeStroke = Math.abs(dEye) - 0.011;
  if (dEyeStroke < aa) {
    blendOver(col, 252, 224, 134, 1 - smoothstep(-aa, aa, dEyeStroke));
  }

  // Glowing golden iris + vertical obsidian pupil
  const dIris = Math.hypot(ex, ey) - 0.036;
  if (dIris < aa) {
    const a = 1 - smoothstep(-aa, aa, dIris);
    blendOver(col, 255, 218, 102, a);
  }
  const dPupil = Math.hypot(ex * 1.8, ey) - 0.018;
  if (dPupil < aa) {
    const a = 1 - smoothstep(-aa, aa, dPupil);
    blendOver(col, 10, 12, 20, a);
  }

  // Stylized Eye of Horus stem below eye inside pyramid
  const dStem = sdSegment(nx, ny, 0, eyeY + 0.048, 0, pyBot - 0.055) - 0.009;
  if (dStem < aa) {
    blendOver(col, 252, 224, 134, 1 - smoothstep(-aa, aa, dStem));
  }
  const dCurl = sdSegment(nx, ny, 0, eyeY + 0.088, 0.042, eyeY + 0.112) - 0.007;
  if (dCurl < aa) {
    blendOver(col, 252, 224, 134, 1 - smoothstep(-aa, aa, dCurl));
  }

  // 5. Top-center Millennium gem sparkle on hex vertex
  const dGem = Math.hypot(nx, ny + 0.72) - 0.036;
  if (dGem < aa) {
    blendOver(col, 255, 232, 152, 1 - smoothstep(-aa, aa, dGem));
  }
  const dGemBottom = Math.hypot(nx, ny - 0.72) - 0.026;
  if (dGemBottom < aa) {
    blendOver(col, 230, 184, 76, 1 - smoothstep(-aa, aa, dGemBottom));
  }

  return col;
}

function renderIconRGBA(size) {
  const buf = Buffer.alloc(size * size * 4);
  const pxScale = 2 / size;
  // 2x2 supersampling offsets for crisp anti-aliased edges
  const offsets = [
    [-0.25, -0.25],
    [0.25, -0.25],
    [-0.25, 0.25],
    [0.25, 0.25],
  ];

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0, g = 0, b = 0;
      for (const [ox, oy] of offsets) {
        const nx = ((x + 0.5 + ox) / size) * 2 - 1;
        const ny = ((y + 0.5 + oy) / size) * 2 - 1;
        const c = sampleIcon(nx, ny, pxScale);
        r += c[0];
        g += c[1];
        b += c[2];
      }
      const idx = (y * size + x) * 4;
      buf[idx] = clamp(Math.round(r / 4), 0, 255);
      buf[idx + 1] = clamp(Math.round(g / 4), 0, 255);
      buf[idx + 2] = clamp(Math.round(b / 4), 0, 255);
      buf[idx + 3] = 255;
    }
  }
  return buf;
}

const FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <defs>
    <radialGradient id="bg" cx="50%" cy="46%" r="60%">
      <stop offset="0%" stop-color="#25293e"/>
      <stop offset="55%" stop-color="#111521"/>
      <stop offset="100%" stop-color="#090b10"/>
    </radialGradient>
    <linearGradient id="gold" x1="15%" y1="10%" x2="85%" y2="90%">
      <stop offset="0%" stop-color="#fce088"/>
      <stop offset="48%" stop-color="#e6b84c"/>
      <stop offset="100%" stop-color="#b47e26"/>
    </linearGradient>
    <linearGradient id="cardBg" x1="0%" y1="0%" x2="0%" y2="100%">
      <stop offset="0%" stop-color="#1b2033"/>
      <stop offset="100%" stop-color="#0e111c"/>
    </linearGradient>
  </defs>
  <rect width="512" height="512" rx="104" fill="url(#bg)"/>
  <circle cx="256" cy="256" r="214" fill="none" stroke="#e6b84c" stroke-opacity="0.16" stroke-width="3"/>
  <polygon points="256,72 415,164 415,348 256,440 97,348 97,164" fill="#0d101a" fill-opacity="0.65" stroke="url(#gold)" stroke-width="14" stroke-linejoin="round"/>
  <polygon points="256,92 398,174 398,338 256,420 114,338 114,174" fill="none" stroke="#f5d06f" stroke-opacity="0.38" stroke-width="3"/>
  <rect x="169" y="130" width="174" height="252" rx="12" fill="url(#cardBg)" stroke="url(#gold)" stroke-width="9"/>
  <rect x="191" y="176" width="130" height="122" rx="6" fill="#171929" stroke="#e6b84c" stroke-opacity="0.8" stroke-width="4"/>
  <rect x="191" y="310" width="130" height="48" rx="5" fill="#0e111b" stroke="#d6a842" stroke-opacity="0.55" stroke-width="3"/>
  <rect x="212" y="324" width="88" height="6" rx="3" fill="#e6b84c" fill-opacity="0.78"/>
  <rect x="228" y="339" width="56" height="5" rx="2.5" fill="#e6b84c" fill-opacity="0.48"/>
  <polygon points="206,197 306,197 256,282" fill="url(#gold)" fill-opacity="0.88" stroke="#fce088" stroke-width="5" stroke-linejoin="round"/>
  <path d="M225,226 Q256,204 287,226 Q256,248 225,226 Z" fill="#0a0c14" stroke="#fce088" stroke-width="4"/>
  <circle cx="256" cy="226" r="10" fill="#ffda66"/>
  <ellipse cx="256" cy="226" rx="3.5" ry="7.5" fill="#0a0c14"/>
  <line x1="256" y1="240" x2="256" y2="266" stroke="#fce088" stroke-width="4.5" stroke-linecap="round"/>
  <line x1="256" y1="250" x2="268" y2="258" stroke="#fce088" stroke-width="3.5" stroke-linecap="round"/>
  <circle cx="256" cy="72" r="9" fill="#ffe898"/>
  <circle cx="256" cy="440" r="6.5" fill="#e6b84c"/>
</svg>
`;

async function main() {
  await fs.mkdir(OUT_DIR, { recursive: true });

  const sizes = [180, 192, 512];
  for (const size of sizes) {
    const t0 = Date.now();
    const rgba = renderIconRGBA(size);
    const png = encodePNG(size, size, rgba);
    const outPath = path.join(OUT_DIR, `icon-${size}.png`);
    await fs.writeFile(outPath, png);
    console.log(`[icons] Generated ${outPath} (${png.length} bytes, ${Date.now() - t0}ms)`);
  }

  const svgPath = path.join(OUT_DIR, 'favicon.svg');
  await fs.writeFile(svgPath, FAVICON_SVG, 'utf8');
  console.log(`[icons] Generated ${svgPath} (${Buffer.byteLength(FAVICON_SVG)} bytes)`);
}

main().catch((err) => {
  console.error('[icons] Failed:', err);
  process.exit(1);
});
