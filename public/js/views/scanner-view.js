/**
 * Alfredo's Collection — Hybrid Camera Card Scanner
 *
 * 3-Level Yu-Gi-Oh! Card Recognition Engine:
 *   Level 1 (<20ms): Perceptual dHash (64-bit) + 4x4 Normalized RGB Grid artwork matching
 *                    for locked expansions ("Turbo-Visual Mode", foil-resistant & offline-capable).
 *   Level 2 (OCR):   Lazy-loaded Tesseract.js v5 targeting 3 anatomical Yu-Gi-Oh! ROIs
 *                    (Set Code, 8-digit Passcode, Card Title) with auto-inverting foil preprocessing.
 *   Level 3 (1-Tap): Instant result drawer with auto-selected print/rarity, giant "+1" button,
 *                    WebAudio chime + haptic feedback, inline quick-fix search, and session undo history.
 */

import { api } from '../api.js';
import { store } from '../store.js';
import {
  VAULT_EVENTS,
  vaultBus,
  showToast,
  openCardModal,
  normalizeSetCode,
  matchSetCodes,
  getRarityInfo,
  getCardPriceEur,
  formatEur,
  getCardImageUrl,
  getDirectCardImageUrl,
  escapeHtml,
  CONDITIONS,
  LANGUAGES,
} from '../contracts.js';

// High-resolution normalized Yu-Gi-Oh! card canvas (59mm x 86mm aspect ratio)
// Higher resolution preserves tiny 1.5mm Set Code & Passcode strokes!
const CARD_W = 826;
const CARD_H = 1204;

// Exact Konami TCG anatomical ROIs (fractions of card width/height)
const ROI = Object.freeze({
  TITLE:       { x: 0.055, y: 0.048, w: 0.755, h: 0.076 },
  ARTWORK:     { x: 0.118, y: 0.182, w: 0.764, h: 0.520 },
  SETCODE:     { x: 0.540, y: 0.710, w: 0.375, h: 0.036 },
  SETCODE_ALT: { x: 0.045, y: 0.892, w: 0.370, h: 0.045 }, // Pendulum & Link monsters
  PASSCODE:    { x: 0.024, y: 0.946, w: 0.365, h: 0.044 },
});

const TESSERACT_ESM_URLS = [
  'https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.esm.min.js',
  'https://cdn.jsdelivr.net/npm/tesseract.js@5/+esm',
];
const TESSERACT_UMD_URL = 'https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js';

// Module-level scanner state
const state = {
  container: null,
  stream: null,
  videoTrack: null,
  cameraActive: false,
  torchSupported: false,
  torchOn: false,
  zoomSupported: false,
  zoomMin: 1,
  zoomMax: 1,
  zoomCurrent: 1,
  autoScan: false,
  autoScanTimer: null,
  isScanning: false,
  photoPreviewUrl: null,
  photoImage: null,
  soundEnabled: true,

  // Sets & Turbo-Visual Index
  setsLoaded: false,
  allSets: [],
  lockedSetName: '',
  lockedSetCards: [],
  visualIndexCache: new Map(), // Map<setName, Array<{ card, hi, lo, rgb }>>
  indexingToken: 0,
  indexingProgress: { done: 0, total: 0, ready: false },

  // Lazy Tesseract OCR worker
  ocrStatus: 'idle', // 'idle' | 'loading' | 'ready' | 'offline'
  ocrWorker: null,
  ocrInitPromise: null,

  // Last scan & results
  lastAutoArtHash: null,
  lastScanTrace: null,
  candidates: [], // Array<{ card, confidence, method, matchedSetCode, preferredPrintIndex }>
  selectedCandidateIdx: 0,
  selectedPrintIdx: 0,
  selectedLanguage: 'IT',
  selectedCondition: 'NM',

  // Session scan history (for 1-tap undo)
  sessionHistory: [],
};

// Reusable offscreen canvases
const cardCanvas = document.createElement('canvas');
cardCanvas.width = CARD_W;
cardCanvas.height = CARD_H;
const cardCtx = cardCanvas.getContext('2d', { willReadFrequently: true });

const dHashCanvas = document.createElement('canvas');
dHashCanvas.width = 9;
dHashCanvas.height = 8;
const dHashCtx = dHashCanvas.getContext('2d', { willReadFrequently: true });

const rgbCanvas = document.createElement('canvas');
rgbCanvas.width = 4;
rgbCanvas.height = 4;
const rgbCtx = rgbCanvas.getContext('2d', { willReadFrequently: true });

let audioCtx = null;

/* ==========================================================================
   Audio & Haptic Feedback (Zero External Assets)
   ========================================================================== */
function playAddChime() {
  if (!state.soundEnabled) return;
  try {
    const AudioContextCtor = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextCtor) return;
    if (!audioCtx) audioCtx = new AudioContextCtor();
    if (audioCtx.state === 'suspended') {
      audioCtx.resume().catch(() => {});
    }

    const now = audioCtx.currentTime;
    const playTone = (freq, startOffset, dur, peakGain) => {
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, now + startOffset);
      gain.gain.setValueAtTime(0.0001, now + startOffset);
      gain.gain.exponentialRampToValueAtTime(peakGain, now + startOffset + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + startOffset + dur);
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      osc.start(now + startOffset);
      osc.stop(now + startOffset + dur + 0.02);
    };

    playTone(880, 0, 0.11, 0.08);
    playTone(1318.5, 0.07, 0.16, 0.09);
  } catch {
    // Ignore WebAudio restrictions silently
  }

  try {
    navigator.vibrate?.(35);
  } catch {
    // Ignore unsupported vibration API
  }
}

/* ==========================================================================
   Visual Fingerprinting (64-bit dHash + 4x4 Normalized RGB Color Grid)
   ========================================================================== */
function popcount32(v) {
  let x = v >>> 0;
  x = x - ((x >>> 1) & 0x55555555);
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  return (((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

function hammingDistance64(hiA, loA, hiB, loB) {
  return popcount32((hiA ^ hiB) >>> 0) + popcount32((loA ^ loB) >>> 0);
}

/**
 * Computes a 64-bit difference hash (dHash) and a lighting-normalized 4x4 RGB vector
 * from an HTMLImageElement or HTMLCanvasElement (optionally cropped to a source rect).
 */
function computeVisualSignature(source, srcRect = null) {
  const sx = srcRect ? srcRect.x : 0;
  const sy = srcRect ? srcRect.y : 0;
  const sw = srcRect ? srcRect.w : (source.naturalWidth || source.width);
  const sh = srcRect ? srcRect.h : (source.naturalHeight || source.height);

  if (!sw || !sh) return null;

  // 1. 9x8 grayscale dHash -> 64 bits (hi 32 + lo 32)
  dHashCtx.clearRect(0, 0, 9, 8);
  dHashCtx.drawImage(source, sx, sy, sw, sh, 0, 0, 9, 8);
  const dData = dHashCtx.getImageData(0, 0, 9, 8).data;

  const gray = new Float32Array(72);
  for (let i = 0; i < 72; i++) {
    const p = i * 4;
    gray[i] = 0.299 * dData[p] + 0.587 * dData[p + 1] + 0.114 * dData[p + 2];
  }

  let hi = 0;
  let lo = 0;
  let bitIdx = 0;
  for (let y = 0; y < 8; y++) {
    const rowOffset = y * 9;
    for (let x = 0; x < 8; x++) {
      const bit = gray[rowOffset + x] > gray[rowOffset + x + 1] ? 1 : 0;
      if (bitIdx < 32) {
        hi = ((hi << 1) | bit) >>> 0;
      } else {
        lo = ((lo << 1) | bit) >>> 0;
      }
      bitIdx++;
    }
  }

  // 2. 4x4 normalized RGB grid (48 values, mean-centered per channel for foil/exposure tolerance)
  rgbCtx.clearRect(0, 0, 4, 4);
  rgbCtx.drawImage(source, sx, sy, sw, sh, 0, 0, 4, 4);
  const cData = rgbCtx.getImageData(0, 0, 4, 4).data;
  const rgb = new Float32Array(48);

  let meanR = 0;
  let meanG = 0;
  let meanB = 0;
  for (let i = 0; i < 16; i++) {
    const p = i * 4;
    meanR += cData[p];
    meanG += cData[p + 1];
    meanB += cData[p + 2];
  }
  meanR /= 16;
  meanG /= 16;
  meanB /= 16;

  // Keep both relative color tint and spatial layout
  for (let i = 0; i < 16; i++) {
    const p = i * 4;
    const o = i * 3;
    const total = (cData[p] + cData[p + 1] + cData[p + 2]) || 1;
    // Blend spatial contrast + chromatic ratio
    rgb[o] = (cData[p] - meanR) / 255 * 0.6 + (cData[p] / total) * 0.4;
    rgb[o + 1] = (cData[p + 1] - meanG) / 255 * 0.6 + (cData[p + 1] / total) * 0.4;
    rgb[o + 2] = (cData[p + 2] - meanB) / 255 * 0.6 + (cData[p + 2] / total) * 0.4;
  }

  return { hi, lo, rgb };
}

function compareVisualSignatures(sigA, sigB) {
  const hamming = hammingDistance64(sigA.hi, sigA.lo, sigB.hi, sigB.lo);
  const hammingNorm = hamming / 64; // 0 = identical, 0.5 = random

  let rgbDiff = 0;
  for (let i = 0; i < 48; i++) {
    rgbDiff += Math.abs(sigA.rgb[i] - sigB.rgb[i]);
  }
  const rgbNorm = Math.min(1, rgbDiff / 14);

  const combinedDist = hammingNorm * 0.66 + rgbNorm * 0.34;
  const similarity = Math.max(0, Math.min(1, 1 - combinedDist * 1.45));
  return { hamming, combinedDist, similarity };
}

function loadCorsImage(url, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    const timer = window.setTimeout(() => {
      img.onload = null;
      img.onerror = null;
      reject(new Error('Image load timeout'));
    }, timeoutMs);

    img.onload = () => {
      window.clearTimeout(timer);
      resolve(img);
    };
    img.onerror = (err) => {
      window.clearTimeout(timer);
      reject(err || new Error('Image load failed'));
    };
    img.src = url;
  });
}

async function computeCardArtworkSignature(card) {
  const directCropped = getDirectCardImageUrl(card.id, 'cropped');
  const corsThumbUrl = `https://wsrv.nl/?url=${encodeURIComponent(directCropped)}&w=64&h=64`;
  const primaryUrl = getCardImageUrl(card.id, 'cropped', true);
  const candidates = primaryUrl === directCropped
    ? [corsThumbUrl, directCropped]
    : [primaryUrl, corsThumbUrl, directCropped];

  for (const url of candidates) {
    try {
      const img = await loadCorsImage(url);
      return computeVisualSignature(img);
    } catch {
      // Try next candidate
    }
  }
  return null;
}

/**
 * Indexes all unique cards in a locked expansion for <20ms perceptual visual matching.
 */
async function indexLockedExpansion(setName) {
  const token = ++state.indexingToken;

  if (!setName) {
    state.lockedSetName = '';
    state.lockedSetCards = [];
    state.indexingProgress = { done: 0, total: 0, ready: false };
    updateSetLockStatusUI();
    return;
  }

  state.lockedSetName = setName;
  state.indexingProgress = { done: 0, total: 0, ready: false };
  updateSetLockStatusUI();

  let cards = [];
  try {
    cards = await api.getSetCards(setName);
  } catch (err) {
    console.error('[Scanner] Failed to load set cards:', err);
    showToast(`Impossibile caricare le carte di ${setName}`, 'error');
    return;
  }

  if (token !== state.indexingToken) return;
  state.lockedSetCards = Array.isArray(cards) ? cards : [];

  // Deduplicate by card.id for artwork hashing
  const uniqueMap = new Map();
  for (const card of state.lockedSetCards) {
    if (card?.id && !uniqueMap.has(card.id)) {
      uniqueMap.set(card.id, card);
    }
  }
  const uniqueCards = Array.from(uniqueMap.values());

  // Instant hit if already indexed in this session
  if (state.visualIndexCache.has(setName)) {
    const cached = state.visualIndexCache.get(setName);
    state.indexingProgress = { done: cached.length, total: uniqueCards.length, ready: true };
    updateSetLockStatusUI();
    return;
  }

  state.indexingProgress = { done: 0, total: uniqueCards.length, ready: false };
  updateSetLockStatusUI();

  const indexedEntries = [];
  const CONCURRENCY = 6;
  let cursor = 0;

  async function worker() {
    while (cursor < uniqueCards.length) {
      if (token !== state.indexingToken) return;
      const card = uniqueCards[cursor++];
      const sig = await computeCardArtworkSignature(card);
      if (token !== state.indexingToken) return;
      if (sig) {
        indexedEntries.push({
          card,
          hi: sig.hi,
          lo: sig.lo,
          rgb: sig.rgb,
        });
      }
      state.indexingProgress.done++;
      if (state.indexingProgress.done % 4 === 0 || state.indexingProgress.done === uniqueCards.length) {
        updateSetLockStatusUI();
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, uniqueCards.length) }, worker));

  if (token !== state.indexingToken) return;
  state.visualIndexCache.set(setName, indexedEntries);
  state.indexingProgress = {
    done: indexedEntries.length,
    total: uniqueCards.length,
    ready: true,
  };
  updateSetLockStatusUI();
}

function runVisualMatch(artworkSig) {
  if (!artworkSig || !state.lockedSetName) return [];
  const entries = state.visualIndexCache.get(state.lockedSetName);
  if (!entries || entries.length === 0) return [];

  const scored = [];
  for (const entry of entries) {
    const { hamming, combinedDist, similarity } = compareVisualSignatures(artworkSig, entry);
    scored.push({
      card: entry.card,
      hamming,
      combinedDist,
      similarity,
      confidence: Math.round(similarity * 100),
    });
  }

  scored.sort((a, b) => a.combinedDist - b.combinedDist);
  return scored.slice(0, 6);
}

/* ==========================================================================
   Foil-Resistant, Polarity-Aware & Illumination-Flattened OCR Preprocessing
   ========================================================================== */
function sharpenGrayBuffer(buf, w, h, amount = 0.55) {
  const out = new Float32Array(buf.length);
  out.set(buf);
  for (let y = 1; y < h - 1; y++) {
    const row = y * w;
    for (let x = 1; x < w - 1; x++) {
      const idx = row + x;
      const center = buf[idx];
      const lap =
        4 * center -
        buf[idx - 1] -
        buf[idx + 1] -
        buf[idx - w] -
        buf[idx + w];
      out[idx] = Math.max(0, Math.min(255, center + amount * lap));
    }
  }
  return out;
}

/**
 * Crops, upscales, flattens uneven shadow/foil illumination, sharpens strokes,
 * and outputs crisp dark-ink-on-pure-white-background for Tesseract.
 *
 * invertMode:
 *   - 'normal' : never invert (ideal for Set Code & Passcode which are dark ink on card border)
 *   - 'invert' : force invert (for white/silver/gold text on dark headers)
 *   - 'auto'   : compare dark stroke tail (p50 - p08) vs bright stroke tail (p92 - p50)
 *                so dim indoor lighting NEVER falsely inverts black ink!
 */
function preprocessTextROI(sourceCanvas, roi, options = {}) {
  const { scale = 2.4, pad = 18, invertMode = 'auto' } = options;
  const sx = Math.max(0, Math.floor(roi.x * sourceCanvas.width));
  const sy = Math.max(0, Math.floor(roi.y * sourceCanvas.height));
  const sw = Math.max(12, Math.min(sourceCanvas.width - sx, Math.floor(roi.w * sourceCanvas.width)));
  const sh = Math.max(12, Math.min(sourceCanvas.height - sy, Math.floor(roi.h * sourceCanvas.height)));

  const outW = Math.round(sw * scale);
  const outH = Math.round(sh * scale);

  const canvas = document.createElement('canvas');
  canvas.width = outW + pad * 2;
  canvas.height = outH + pad * 2;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });

  // Pure white quiet margin around single-line crops dramatically improves Tesseract PSM 7
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(sourceCanvas, sx, sy, sw, sh, pad, pad, outW, outH);

  const imgData = ctx.getImageData(pad, pad, outW, outH);
  const data = imgData.data;
  const count = outW * outH;
  const rawGray = new Float32Array(count);
  const hist = new Uint32Array(256);

  for (let i = 0; i < count; i++) {
    const p = i * 4;
    const g = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
    rawGray[i] = g;
    hist[Math.min(255, Math.max(0, Math.round(g)))]++;
  }

  const percentile = (q) => {
    const target = count * q;
    let acc = 0;
    for (let v = 0; v < 256; v++) {
      acc += hist[v];
      if (acc >= target) return v;
    }
    return 255;
  };

  const p08 = percentile(0.08);
  const p50 = percentile(0.50); // Median = true background luminance!
  const p92 = percentile(0.92);

  const darkTail = p50 - p08;
  const brightTail = p92 - p50;

  let shouldInvert = false;
  if (invertMode === 'invert') {
    shouldInvert = true;
  } else if (invertMode === 'normal') {
    shouldInvert = false;
  } else {
    // Only invert when bright strokes stand out significantly more than dark strokes
    // OR the card header background itself is very dark (e.g. Xyz black / dark Spell-Trap) with bright text
    shouldInvert = (brightTail > darkTail * 1.25 && brightTail > 18) || (p50 < 62 && p92 > p50 + 25);
  }

  // Oriented gray where strokes are LOW values and background is HIGH values
  const oriented = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    oriented[i] = shouldInvert ? 255 - rawGray[i] : rawGray[i];
  }

  // 1D horizontal sliding-window background estimate to remove left-to-right lamp glare / shadow gradients
  const colBg = new Float32Array(outW);
  const colMed = new Float32Array(outW);
  const colSample = [];
  for (let x = 0; x < outW; x++) {
    colSample.length = 0;
    for (let y = 0; y < outH; y += 2) {
      colSample.push(oriented[y * outW + x]);
    }
    colSample.sort((a, b) => a - b);
    // 72nd percentile of each column tracks background even across thick letters
    colMed[x] = colSample[Math.min(colSample.length - 1, Math.floor(colSample.length * 0.72))];
  }
  const winR = Math.max(12, Math.round(outW * 0.08));
  for (let x = 0; x < outW; x++) {
    let s = 0;
    let n = 0;
    const x0 = Math.max(0, x - winR);
    const x1 = Math.min(outW - 1, x + winR);
    for (let k = x0; k <= x1; k++) {
      s += colMed[k];
      n++;
    }
    colBg[x] = Math.max(35, s / n);
  }

  // Flatten illumination relative to local column background (background -> ~245)
  const flattened = new Float32Array(count);
  for (let y = 0; y < outH; y++) {
    const row = y * outW;
    for (let x = 0; x < outW; x++) {
      const idx = row + x;
      const norm = (oriented[idx] / colBg[x]) * 242;
      flattened[idx] = Math.max(0, Math.min(255, norm));
    }
  }

  // Unsharp mask to crisp up slightly soft iPhone close-up strokes
  const sharp = sharpenGrayBuffer(flattened, outW, outH, 0.6);

  // Re-compute dynamic range on sharpened flattened buffer
  const fHist = new Uint32Array(256);
  for (let i = 0; i < count; i++) {
    fHist[Math.min(255, Math.max(0, Math.round(sharp[i])))]++;
  }
  const fPercentile = (q) => {
    const target = count * q;
    let acc = 0;
    for (let v = 0; v < 256; v++) {
      acc += fHist[v];
      if (acc >= target) return v;
    }
    return 255;
  };

  const inkLow = fPercentile(0.05);
  const bgHigh = Math.max(inkLow + 28, fPercentile(0.75));
  const span = bgHigh - inkLow;

  for (let i = 0; i < count; i++) {
    let v = ((sharp[i] - inkLow) / span);
    if (v < 0) v = 0;
    else if (v > 1) v = 1;

    // Push background cleanly to pure white (> 0.78 -> 1.0) while keeping anti-aliased dark letter edges
    let out;
    if (v > 0.78) {
      out = 255;
    } else {
      const s = v / 0.78;
      out = Math.round((s * s * (3 - 2 * s)) * 255);
    }

    const p = i * 4;
    data[p] = out;
    data[p + 1] = out;
    data[p + 2] = out;
    data[p + 3] = 255;
  }

  // Erase horizontal card-frame border lines near top/bottom edges of the ROI crop
  // (A continuous frame border has >58% dark pixels across the entire row; real text rows do not)
  const edgeBand = Math.floor(outH * 0.26);
  for (let y = 0; y < outH; y++) {
    if (y >= edgeBand && y < outH - edgeBand) continue;
    let darkCount = 0;
    const rowStart = y * outW;
    for (let x = 0; x < outW; x++) {
      if (data[(rowStart + x) * 4] < 145) darkCount++;
    }
    if (darkCount > outW * 0.56) {
      for (let yClean = Math.max(0, y - 1); yClean <= Math.min(outH - 1, y + 1); yClean++) {
        const rs = yClean * outW;
        for (let x = 0; x < outW; x++) {
          const p = (rs + x) * 4;
          data[p] = 255;
          data[p + 1] = 255;
          data[p + 2] = 255;
        }
      }
    }
  }

  ctx.putImageData(imgData, pad, pad);
  return canvas;
}

/**
 * Prepares a clean, illumination-flattened full-image canvas for unaligned / 3:4 desk photos.
 */
function preprocessFullPhotoForOcr(img, maxDim = 1400) {
  const iw = img.naturalWidth || img.width;
  const ih = img.naturalHeight || img.height;
  const scale = Math.min(1.5, maxDim / Math.max(iw, ih));
  const w = Math.max(32, Math.round(iw * scale));
  const h = Math.max(32, Math.round(ih * scale));

  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(img, 0, 0, w, h);

  const imgData = ctx.getImageData(0, 0, w, h);
  const d = imgData.data;
  const n = w * h;
  const gray = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const p = i * 4;
    gray[i] = 0.299 * d[p] + 0.587 * d[p + 1] + 0.114 * d[p + 2];
  }
  const sharp = sharpenGrayBuffer(gray, w, h, 0.5);
  for (let i = 0; i < n; i++) {
    const p = i * 4;
    const v = Math.round(sharp[i]);
    d[p] = v;
    d[p + 1] = v;
    d[p + 2] = v;
    d[p + 3] = 255;
  }
  ctx.putImageData(imgData, 0, 0);
  return c;
}

/* ==========================================================================
   Lazy-Loaded Tesseract.js v5 Worker
   ========================================================================== */
function loadScriptOnce(src) {
  return new Promise((resolve, reject) => {
    const existing = document.querySelector(`script[src="${src}"]`);
    if (existing) {
      if (window.Tesseract) return resolve(window.Tesseract);
      existing.addEventListener('load', () => resolve(window.Tesseract), { once: true });
      existing.addEventListener('error', reject, { once: true });
      return;
    }
    const script = document.createElement('script');
    script.src = src;
    script.async = true;
    script.onload = () => resolve(window.Tesseract);
    script.onerror = reject;
    document.head.appendChild(script);
  });
}

async function importTesseractModule() {
  for (const url of TESSERACT_ESM_URLS) {
    try {
      const mod = await import(/* @vite-ignore */ url);
      const apiObj = mod?.default?.createWorker ? mod.default : mod;
      if (apiObj?.createWorker) return apiObj;
    } catch {
      // Try next CDN URL
    }
  }
  const umd = await loadScriptOnce(TESSERACT_UMD_URL);
  if (umd?.createWorker) return umd;
  throw new Error('Impossibile caricare Tesseract.js');
}

async function ensureOcrWorker() {
  if (state.ocrWorker) return state.ocrWorker;
  if (state.ocrInitPromise) return state.ocrInitPromise;

  state.ocrStatus = 'loading';
  updateOcrStatusUI();

  state.ocrInitPromise = (async () => {
    try {
      const Tesseract = await importTesseractModule();
      const worker = await Tesseract.createWorker('eng');
      state.ocrWorker = worker;
      state.ocrStatus = 'ready';
      updateOcrStatusUI();
      return worker;
    } catch (err) {
      console.warn('[Scanner OCR] Unavailable (offline or blocked CDN):', err);
      state.ocrStatus = 'offline';
      state.ocrInitPromise = null;
      updateOcrStatusUI();
      return null;
    }
  })();

  return state.ocrInitPromise;
}

/* ==========================================================================
   OCR Text Parsers & Fuzzy Matching Helpers
   ========================================================================== */
function repairNumericDigits(str) {
  return String(str || '')
    .toUpperCase()
    .replace(/[ODQ]/g, '0')
    .replace(/[IL|!]/g, '1')
    .replace(/Z/g, '2')
    .replace(/S/g, '5')
    .replace(/G/g, '6')
    .replace(/B/g, '8');
}

function resolveFuzzyPrefix(rawPrefix) {
  const up = String(rawPrefix || '').toUpperCase();
  if (!up) return up;
  if (!state.allSets || state.allSets.length === 0) return up;

  const knownCodes = new Set(
    state.allSets.map((s) => String(s.set_code || '').toUpperCase()).filter(Boolean)
  );
  if (knownCodes.has(up)) return up;

  // Common OCR confusion inside alphanumeric set prefixes (e.g. RAO1 / RAO01 -> RA01, MP2A -> MP24, L0B -> LOB)
  const dedupZero = up.replace(/O0|0O/g, '0');
  const variants = new Set([
    up,
    dedupZero,
    dedupZero.replace(/O/g, '0'),
    up.replace(/O/g, '0'),
    up.replace(/0/g, 'O'),
    up.replace(/I/g, '1'),
    up.replace(/1/g, 'I'),
    dedupZero.replace(/O/g, '0').replace(/I/g, '1'),
  ]);
  // Often last 2 chars of modern Yu-Gi-Oh! set prefixes are digits (RA01, MP24, OP25,MZMI)
  if (up.length === 4) {
    variants.add(up.slice(0, 2) + repairNumericDigits(up.slice(2)));
  }
  for (const v of variants) {
    if (knownCodes.has(v)) return v;
  }
  return up;
}

function extractSetCodeCandidates(rawText) {
  if (!rawText) return [];
  const cleaned = rawText
    .toUpperCase()
    .replace(/[–—~_.:]/g, '-')
    .replace(/\s*-\s*/g, '-');

  const results = new Set();
  const regex = /([A-Z0-9]{2,6})-([A-Z0-9]{0,3}?)([0-9OILSBZGDQ]{2,4})\b/g;
  let match;
  while ((match = regex.exec(cleaned)) !== null) {
    const [, rawPrefix, rawRegion, rawNum] = match;
    const prefix = resolveFuzzyPrefix(rawPrefix);
    // Region is letters only (IT, EN, FR, DE, ES, PT, JP, E, I, etc.)
    const region = rawRegion.replace(/[^A-Z]/g, '');
    const fixedNum = repairNumericDigits(rawNum).replace(/[^0-9]/g, '');
    if (fixedNum.length >= 2 && fixedNum.length <= 4) {
      const candidate = `${prefix}-${region}${fixedNum}`;
      const norm = normalizeSetCode(candidate);
      if (norm && !norm.isPrefixOnly) {
        results.add(norm.raw);
      }
    }
  }
  return Array.from(results);
}

function extractPasscodeCandidates(rawText) {
  if (!rawText) return [];
  const results = new Set();
  // 1. Direct digit sequences before aggressive global replacement
  const direct = String(rawText).match(/\b\d{7,8}\b/g) || [];
  for (const d of direct) results.add(d);

  // 2. Token-by-token digit repair for pure code tokens
  const tokens = String(rawText).split(/\s+/);
  for (const tok of tokens) {
    const stripped = tok.replace(/[^A-Za-z0-9]/g, '');
    if (stripped.length >= 7 && stripped.length <= 9) {
      const rep = repairNumericDigits(stripped);
      if (/^\d{7,8}$/.test(rep)) {
        results.add(rep);
      }
    }
  }

  // 3. Compact join if single-line passcode ROI had an internal space (e.g. "1455 8127")
  if (rawText.length <= 16) {
    const compact = repairNumericDigits(rawText).replace(/[^0-9]/g, '');
    if (/^\d{7,8}$/.test(compact)) {
      results.add(compact);
    }
  }
  return Array.from(results);
}

function repairAlphaWords(text) {
  return String(text || '')
    .split(/\s+/)
    .map((word) => {
      // If token has mostly letters, fix 0->O and 1->I inside words (e.g. FI0RITURA -> FIORITURA, SPR1NG -> SPRING)
      const letters = (word.match(/[A-Za-zÀ-ÿ]/g) || []).length;
      if (letters >= 2) {
        return word.replace(/0/g, 'O').replace(/1/g, 'I');
      }
      return word;
    })
    .join(' ');
}

function cleanCardTitleOCR(rawText) {
  let s = String(rawText || '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/[^a-zA-ZÀ-ÿ0-9\s'\-&]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  // Strip stray 1-char border artifacts at start/end (e.g. "| ASH BLOSSOM..." or "...SPRING I")
  s = s.replace(/^[|Il1!jJ]\s+/, '').replace(/\s+[|Il1!jJ@]$/, '');
  s = repairAlphaWords(s);
  return s.trim();
}

function normalizeForMatch(str) {
  return String(str || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function diceBigramSimilarity(a, b) {
  const s1 = a.replace(/\s+/g, '');
  const s2 = b.replace(/\s+/g, '');
  if (!s1 || !s2) return 0;
  if (s1 === s2) return 1;
  if (s1.length < 2 || s2.length < 2) return 0;

  const bigrams = new Map();
  for (let i = 0; i < s1.length - 1; i++) {
    const bg = s1.slice(i, i + 2);
    bigrams.set(bg, (bigrams.get(bg) || 0) + 1);
  }
  let hits = 0;
  for (let i = 0; i < s2.length - 1; i++) {
    const bg = s2.slice(i, i + 2);
    const count = bigrams.get(bg) || 0;
    if (count > 0) {
      bigrams.set(bg, count - 1);
      hits++;
    }
  }
  return (2 * hits) / ((s1.length - 1) + (s2.length - 1));
}

function scoreTitleSimilarity(query, cardName) {
  const q = normalizeForMatch(query);
  const c = normalizeForMatch(cardName);
  if (!q || !c) return 0;
  if (q === c) return 1;
  if (c.includes(q) && q.length >= 5) return 0.92;

  const dice = diceBigramSimilarity(q, c);

  const qTokens = q.split(' ').filter((t) => t.length >= 3);
  const cTokens = c.split(' ').filter((t) => t.length >= 3);
  if (qTokens.length === 0 || cTokens.length === 0) return dice;

  let matched = 0;
  for (const qt of qTokens) {
    if (
      cTokens.some(
        (ct) =>
          ct === qt ||
          ct.startsWith(qt) ||
          qt.startsWith(ct) ||
          diceBigramSimilarity(qt, ct) >= 0.72
      )
    ) {
      matched++;
    }
  }
  const tokenScore = matched / Math.max(qTokens.length, cTokens.length * 0.85);
  return Math.max(dice, dice * 0.55 + tokenScore * 0.45);
}

const TITLE_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'into', 'card', 'monster', 'spell', 'trap',
  'del', 'della', 'dello', 'degli', 'delle', 'dalla', 'dalle', 'con', 'nel', 'nella', 'alla', 'alle', 'gli', 'una', 'uno',
]);

/**
 * Typo-tolerant multi-keyword card search!
 * YGOPRODeck's `fname=` rejects the entire query if even 1 symbol (like `&` read as `8`) or 1 letter is off.
 * Querying the strongest individual keywords/stems in parallel and ranking by Dice bigram similarity
 * recovers the exact card even with noisy camera OCR!
 */
async function fuzzySearchByOcrTitle(rawOcrTitle) {
  const norm = normalizeForMatch(rawOcrTitle);
  if (norm.length < 3) return [];

  const words = norm
    .split(' ')
    .filter((w) => w.length >= 4 && !TITLE_STOPWORDS.has(w) && !/^\d+$/.test(w));

  // Rank keywords by length descending (longer words are far more specific in Yu-Gi-Oh!)
  const sortedWords = [...new Set(words)].sort((a, b) => b.length - a.length);

  const queries = new Set();
  if (norm.length >= 4 && norm.length <= 34 && !/\b\d\b/.test(norm)) {
    queries.add(rawOcrTitle);
  }
  for (const w of sortedWords.slice(0, 3)) {
    queries.add(w);
    // Add 5-char stem for long words in case the ending was clipped or blurred
    if (w.length >= 7) {
      queries.add(w.slice(0, 5));
    }
  }

  const queryList = Array.from(queries).slice(0, 4);
  if (queryList.length === 0) return [];

  const responses = await Promise.all(
    queryList.map((q) => api.searchCards({ q, limit: 35 }).catch(() => ({ data: [] })))
  );

  const uniqueCards = new Map();
  for (const res of responses) {
    const arr = Array.isArray(res?.data) ? res.data : [];
    for (const c of arr) {
      if (c?.id && !uniqueCards.has(c.id)) {
        uniqueCards.set(c.id, c);
      }
    }
  }

  const scored = [];
  for (const card of uniqueCards.values()) {
    const sim = Math.max(
      scoreTitleSimilarity(rawOcrTitle, card.name || ''),
      scoreTitleSimilarity(rawOcrTitle, card.name_en || '')
    );
    if (sim >= 0.44) {
      scored.push({ card, sim });
    }
  }

  scored.sort((a, b) => b.sim - a.sim);
  return scored.slice(0, 6);
}

/**
 * Extracts a candidate card title line from multi-line full-photo OCR output,
 * ignoring Yu-Gi-Oh! rulebook boilerplate, stats, and copyright lines.
 */
function pickTitleLineFromFullText(fullText) {
  if (!fullText) return '';
  const IGNORE_LINE = /\b(ATK|DEF|KONAMI|SHUEISHA|STUDIO\s*DICE|EDITION|EDIZIONE|REPLICA|TUNER|EFFECT|EFFETTO|FUSION|SYNCHRO|PENDULUM|SPELL\s*CARD|CARTA\s*MAGIA|TRAP\s*CARD|CARTA\s*TRAPPOLA)\b/i;

  const lines = String(fullText)
    .split(/[\r\n]+/)
    .map((l) => cleanCardTitleOCR(l))
    .filter((l) => l.length >= 4 && l.length <= 46 && !IGNORE_LINE.test(l));

  for (const line of lines) {
    const alphaCount = (line.match(/[A-Za-zÀ-ÿ]/g) || []).length;
    if (alphaCount >= 4) {
      return line;
    }
  }
  return '';
}

/**
 * Automatically detects a rectangular card sitting on a contrasting desk/playmat/hand
 * inside a wider photo (e.g. a 3:4 iPhone native photo!).
 */
function detectCardBoundsOnBackground(img) {
  const iw = img.naturalWidth || img.width;
  const ih = img.naturalHeight || img.height;
  if (!iw || !ih) return null;

  const sw = 180;
  const sh = Math.max(60, Math.round((ih / iw) * sw));
  const c = document.createElement('canvas');
  c.width = sw;
  c.height = sh;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(img, 0, 0, sw, sh);
  const d = ctx.getImageData(0, 0, sw, sh).data;

  // Sample outer perimeter pixels to model background RGB
  let bgR = 0;
  let bgG = 0;
  let bgB = 0;
  let bgN = 0;
  const addBg = (x, y) => {
    const p = (y * sw + x) * 4;
    bgR += d[p];
    bgG += d[p + 1];
    bgB += d[p + 2];
    bgN++;
  };
  for (let x = 0; x < sw; x += 2) {
    addBg(x, 1);
    addBg(x, sh - 2);
  }
  for (let y = 0; y < sh; y += 2) {
    addBg(1, y);
    addBg(sw - 2, y);
  }
  bgR /= bgN;
  bgG /= bgN;
  bgB /= bgN;

  // Compute border color variance to adapt threshold
  let bgVar = 0;
  for (let x = 0; x < sw; x += 4) {
    const p = (1 * sw + x) * 4;
    bgVar += Math.abs(d[p] - bgR) + Math.abs(d[p + 1] - bgG) + Math.abs(d[p + 2] - bgB);
  }
  const avgBorderDiff = bgVar / Math.max(1, Math.ceil(sw / 4));
  const thresh = Math.max(42, avgBorderDiff * 2.3);

  const rowHits = new Uint16Array(sh);
  const colHits = new Uint16Array(sw);
  let fgTotal = 0;

  for (let y = 3; y < sh - 3; y++) {
    for (let x = 3; x < sw - 3; x++) {
      const p = (y * sw + x) * 4;
      const diff = Math.abs(d[p] - bgR) + Math.abs(d[p + 1] - bgG) + Math.abs(d[p + 2] - bgB);
      if (diff > thresh) {
        rowHits[y]++;
        colHits[x]++;
        fgTotal++;
      }
    }
  }

  // If foreground covers almost everything (>88%) or almost nothing (<12%), photo is already full-bleed or uniform
  const ratioFg = fgTotal / (sw * sh);
  if (ratioFg < 0.12 || ratioFg > 0.88) return null;

  const minRowCount = sw * 0.22;
  const minColCount = sh * 0.22;
  let top = -1;
  let bottom = -1;
  let left = -1;
  let right = -1;

  for (let y = 3; y < sh - 3; y++) {
    if (rowHits[y] >= minRowCount) { top = y; break; }
  }
  for (let y = sh - 4; y >= 3; y--) {
    if (rowHits[y] >= minRowCount) { bottom = y; break; }
  }
  for (let x = 3; x < sw - 3; x++) {
    if (colHits[x] >= minColCount) { left = x; break; }
  }
  for (let x = sw - 4; x >= 3; x--) {
    if (colHits[x] >= minColCount) { right = x; break; }
  }

  if (top < 0 || left < 0 || bottom - top < sh * 0.30 || right - left < sw * 0.25) {
    return null;
  }

  const bw = (right - left) / sw * iw;
  const bh = (bottom - top) / sh * ih;
  const aspect = bw / bh;
  // Sanity-check that detected object resembles a vertical card (0.52 .. 0.86)
  if (aspect < 0.50 || aspect > 0.88) return null;

  return {
    sx: Math.max(0, (left / sw) * iw),
    sy: Math.max(0, (top / sh) * ih),
    sw: Math.min(iw, bw),
    sh: Math.min(ih, bh),
  };
}

/* ==========================================================================
   Frame Extraction (Live Video 59:86 Overlay Crop OR Uploaded Photo)
   ========================================================================== */
function captureCardFrameToCanvas() {
  const viewportEl = state.container?.querySelector('#scanner-viewport');
  const frameEl = state.container?.querySelector('#scanner-frame');
  const videoEl = state.container?.querySelector('#scanner-video');

  // Case 1: Live camera stream active
  if (state.cameraActive && videoEl && videoEl.readyState >= 2 && videoEl.videoWidth > 0) {
    const vw = videoEl.videoWidth;
    const vh = videoEl.videoHeight;
    const vpRect = viewportEl.getBoundingClientRect();
    const frRect = frameEl.getBoundingClientRect();

    // Exact mapping for CSS `object-fit: cover`
    const scale = Math.max(vpRect.width / vw, vpRect.height / vh);
    const dispW = vw * scale;
    const dispH = vh * scale;
    const offsetX = (vpRect.width - dispW) / 2;
    const offsetY = (vpRect.height - dispH) / 2;

    let sx = ((frRect.left - vpRect.left) - offsetX) / scale;
    let sy = ((frRect.top - vpRect.top) - offsetY) / scale;
    let sw = frRect.width / scale;
    let sh = frRect.height / scale;

    sx = Math.max(0, Math.min(vw - 10, sx));
    sy = Math.max(0, Math.min(vh - 10, sy));
    sw = Math.max(10, Math.min(vw - sx, sw));
    sh = Math.max(10, Math.min(vh - sy, sh));

    cardCtx.clearRect(0, 0, CARD_W, CARD_H);
    cardCtx.drawImage(videoEl, sx, sy, sw, sh, 0, 0, CARD_W, CARD_H);
    return true;
  }

  // Case 2: Uploaded / captured static photo (e.g. iPhone native camera 3:4 macro photo!)
  if (state.photoImage && state.photoImage.naturalWidth > 0) {
    const img = state.photoImage;
    const iw = img.naturalWidth;
    const ih = img.naturalHeight;
    const ratio = iw / ih;

    let sx = 0;
    let sy = 0;
    let sw = iw;
    let sh = ih;

    // 1. First try automatic foreground card detection if card sits on a desk/hand/playmat!
    const detected = detectCardBoundsOnBackground(img);
    if (detected) {
      sx = detected.sx;
      sy = detected.sy;
      sw = detected.sw;
      sh = detected.sh;
    } else if (ratio < 0.62 || ratio > 0.74) {
      // 2. Otherwise if not already exact Yu-Gi-Oh! ratio (~0.686), crop centered 59:86 region
      const targetRatio = 59 / 86;
      if (ratio > targetRatio) {
        sh = ih * 0.90;
        sw = sh * targetRatio;
      } else {
        sw = iw * 0.90;
        sh = sw / targetRatio;
      }
      sx = (iw - sw) / 2;
      sy = (ih - sh) / 2;
    }

    cardCtx.clearRect(0, 0, CARD_W, CARD_H);
    cardCtx.drawImage(img, sx, sy, sw, sh, 0, 0, CARD_W, CARD_H);
    return true;
  }

  return false;
}

/* ==========================================================================
   3-Level Hybrid Recognition Orchestrator
   ========================================================================== */
function getCardPrintsList(card) {
  if (!card) return [];
  if (Array.isArray(card.setPrints) && card.setPrints.length > 0) {
    return card.setPrints;
  }
  if (Array.isArray(card.card_sets) && card.card_sets.length > 0) {
    return card.card_sets;
  }
  if (card.setEntry) return [card.setEntry];
  return [{
    set_name: 'Stampa Standard',
    set_code: String(card.id || ''),
    set_rarity: 'Common',
    set_price: String(getCardPriceEur(card) || '0'),
  }];
}

function findPreferredPrintIndex(card, matchedSetCode = null) {
  const prints = getCardPrintsList(card);
  if (prints.length <= 1) return 0;

  if (matchedSetCode) {
    const exactCodeIdx = prints.findIndex((p) => matchSetCodes(p.set_code, matchedSetCode));
    if (exactCodeIdx >= 0) return exactCodeIdx;
  }

  if (state.lockedSetName) {
    const lockedLower = state.lockedSetName.toLowerCase();
    const setIdx = prints.findIndex((p) => String(p.set_name || '').toLowerCase() === lockedLower);
    if (setIdx >= 0) return setIdx;
  }

  // Auto-select printing belonging to a Folder where Alfredo is MISSING this card!
  const folderStatus = store.getCardFolderStatus?.(card);
  if (folderStatus?.inFolders?.length > 0) {
    const missingFolder = folderStatus.inFolders.find((f) => f.isMissing);
    if (missingFolder) {
      const targetLower = missingFolder.setName.toLowerCase();
      const idx = prints.findIndex((p) => String(p.set_name || '').toLowerCase() === targetLower);
      if (idx >= 0) return idx;
    }
    const firstFolder = folderStatus.inFolders[0];
    if (firstFolder) {
      const targetLower = firstFolder.setName.toLowerCase();
      const idx = prints.findIndex((p) => String(p.set_name || '').toLowerCase() === targetLower);
      if (idx >= 0) return idx;
    }
  }

  return 0;
}

function mergeCandidates(list) {
  const byId = new Map();

  for (const item of list) {
    if (!item?.card?.id) continue;
    const key = String(item.card.id);
    const existing = byId.get(key);
    if (!existing) {
      byId.set(key, { ...item });
    } else {
      // Combine confidence when multiple levels agree on the same card!
      const boosted = Math.min(99, Math.max(existing.confidence, item.confidence) + 9);
      const keepNewMethod = item.priority > existing.priority;
      byId.set(key, {
        card: existing.card.card_sets?.length >= (item.card.card_sets?.length || 0)
          ? existing.card
          : item.card,
        confidence: boosted,
        priority: Math.max(existing.priority, item.priority),
        method: keepNewMethod ? item.method : existing.method,
        matchedSetCode: item.matchedSetCode || existing.matchedSetCode || null,
      });
    }
  }

  return Array.from(byId.values())
    .sort((a, b) => b.confidence - a.confidence || b.priority - a.priority)
    .slice(0, 6);
}

async function runHybridScan({ isAuto = false } = {}) {
  if (state.isScanning) return;
  const captured = captureCardFrameToCanvas();
  if (!captured) {
    if (!isAuto) {
      showToast('Avvia la fotocamera o carica una foto di una carta', 'warning');
    }
    return;
  }

  // Compute Artwork visual signature right away (used both for Level 1 match & Auto-Scan deduplication)
  const artRect = {
    x: Math.round(ROI.ARTWORK.x * CARD_W),
    y: Math.round(ROI.ARTWORK.y * CARD_H),
    w: Math.round(ROI.ARTWORK.w * CARD_W),
    h: Math.round(ROI.ARTWORK.h * CARD_H),
  };
  const artSig = computeVisualSignature(cardCanvas, artRect);

  // In Auto-Scan mode, skip if user is holding the exact same static card frame
  if (isAuto && artSig && state.lastAutoArtHash) {
    const frameDelta = hammingDistance64(
      artSig.hi,
      artSig.lo,
      state.lastAutoArtHash.hi,
      state.lastAutoArtHash.lo
    );
    if (frameDelta <= 5 && state.candidates.length > 0) {
      return;
    }
  }
  if (artSig) {
    state.lastAutoArtHash = { hi: artSig.hi, lo: artSig.lo };
  }

  state.isScanning = true;
  setScanningUIState(true, 'Analisi carta in corso...');

  const collected = [];
  const trace = {
    visualTop: null,
    setCodeRaw: '',
    passcodeRaw: '',
    titleRaw: '',
    elapsedMs: 0,
  };
  const t0 = performance.now();

  try {
    // ------------------------------------------------------------------
    // LEVEL 1 (<20ms): Visual Artwork Matching in Locked Expansion
    // ------------------------------------------------------------------
    if (state.lockedSetName && artSig) {
      const visualHits = runVisualMatch(artSig);
      if (visualHits.length > 0) {
        trace.visualTop = `${visualHits[0].card.name} (${visualHits[0].confidence}%)`;
        for (const hit of visualHits) {
          if (hit.confidence >= 42) {
            collected.push({
              card: hit.card,
              confidence: Math.min(95, hit.confidence),
              priority: 2,
              method: 'Match Visivo Artwork',
              matchedSetCode: hit.card.setEntry?.set_code || null,
            });
          }
        }

        // Flash instant Level 1 result immediately while OCR refines Set Code!
        if (collected.length > 0 && collected[0].confidence >= 60) {
          applyScanResults(mergeCandidates(collected), {
            ...trace,
            elapsedMs: Math.round(performance.now() - t0),
          });
        }
      }
    }

    // ------------------------------------------------------------------
    // LEVEL 2: Lazy-Loaded Tesseract.js OCR (Set Code -> Passcode -> Title)
    // ------------------------------------------------------------------
    const worker = await ensureOcrWorker();
    let gotExactIdMatch = false;

    if (worker) {
      const resolveCodesIntoCandidates = async (codes) => {
        let hit = false;
        for (const code of codes) {
          if (state.lockedSetCards.length > 0) {
            const localMatches = state.lockedSetCards.filter((c) => {
              const prints = getCardPrintsList(c);
              return prints.some((p) => matchSetCodes(p.set_code, code));
            });
            for (const card of localMatches) {
              collected.push({
                card,
                confidence: 98,
                priority: 5,
                method: `Codice ${code}`,
                matchedSetCode: code,
              });
              hit = true;
            }
          }
          try {
            const apiMatches = await api.lookupByCodeOrPasscode(code);
            if (Array.isArray(apiMatches) && apiMatches.length > 0) {
              for (const card of apiMatches.slice(0, 4)) {
                collected.push({
                  card,
                  confidence: 97,
                  priority: 5,
                  method: `Codice ${code}`,
                  matchedSetCode: code,
                });
                hit = true;
              }
            }
          } catch (err) {
            console.warn('[Scanner] Set code lookup failed:', err);
          }
        }
        return hit;
      };

      const resolvePasscodesIntoCandidates = async (passcodes) => {
        let hit = false;
        for (const passcode of passcodes) {
          const numericId = Number(passcode);
          if (state.lockedSetCards.length > 0) {
            const localHit = state.lockedSetCards.find(
              (c) => String(c.id) === passcode || Number(c.id) === numericId
            );
            if (localHit) {
              collected.push({
                card: localHit,
                confidence: 99,
                priority: 5,
                method: `Passcode ${passcode}`,
                matchedSetCode: localHit.setEntry?.set_code || null,
              });
              hit = true;
            }
          }
          try {
            const apiMatches = await api.lookupByCodeOrPasscode(passcode);
            if (Array.isArray(apiMatches) && apiMatches.length > 0) {
              for (const card of apiMatches.slice(0, 3)) {
                collected.push({
                  card,
                  confidence: 98,
                  priority: 5,
                  method: `Passcode ${passcode}`,
                  matchedSetCode: null,
                });
                hit = true;
              }
            }
          } catch (err) {
            console.warn('[Scanner] Passcode lookup failed:', err);
          }
        }
        return hit;
      };

      const resolveTitleIntoCandidates = async (titleStr) => {
        if (!titleStr || titleStr.length < 3) return false;
        let hit = false;

        if (state.lockedSetCards.length > 0) {
          const fuzzyLocal = state.lockedSetCards
            .map((card) => ({
              card,
              score: Math.max(
                scoreTitleSimilarity(titleStr, card.name),
                scoreTitleSimilarity(titleStr, card.name_en || '')
              ),
            }))
            .filter((x) => x.score >= 0.44)
            .sort((a, b) => b.score - a.score)
            .slice(0, 4);

          for (const item of fuzzyLocal) {
            collected.push({
              card: item.card,
              confidence: Math.round(Math.min(94, item.score * 95)),
              priority: 3,
              method: 'Titolo OCR',
              matchedSetCode: item.card.setEntry?.set_code || null,
            });
            hit = true;
          }
        }

        try {
          const fuzzyGlobal = await fuzzySearchByOcrTitle(titleStr);
          for (const item of fuzzyGlobal) {
            collected.push({
              card: item.card,
              confidence: Math.max(60, Math.round(Math.min(94, item.sim * 96))),
              priority: 3,
              method: 'Titolo OCR',
              matchedSetCode: null,
            });
            hit = true;
          }
        } catch (err) {
          console.warn('[Scanner] Title search failed:', err);
        }
        return hit;
      };

      // 2A. Set Code ROI (standard below-art right + Pendulum/Link bottom-left) with PSM 7 (SINGLE_LINE)
      setScanningUIState(true, 'Lettura Codice Set...');
      const setCodeCanvas = preprocessTextROI(cardCanvas, ROI.SETCODE, {
        scale: 2.6,
        invertMode: 'auto',
      });
      await worker.setParameters({
        tessedit_pageseg_mode: '7',
        tessedit_char_whitelist: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789- ',
      });
      const setCodeRes = await worker.recognize(setCodeCanvas);
      trace.setCodeRaw = (setCodeRes?.data?.text || '').replace(/\s+/g, ' ').trim();
      let detectedCodes = extractSetCodeCandidates(trace.setCodeRaw);

      if (detectedCodes.length === 0) {
        const altSetCanvas = preprocessTextROI(cardCanvas, ROI.SETCODE_ALT, {
          scale: 2.6,
          invertMode: 'auto',
        });
        const altRes = await worker.recognize(altSetCanvas);
        const altRaw = (altRes?.data?.text || '').replace(/\s+/g, ' ').trim();
        const altCodes = extractSetCodeCandidates(altRaw);
        if (altCodes.length > 0) {
          trace.setCodeRaw = altRaw;
          detectedCodes = altCodes;
        }
      }

      if (detectedCodes.length > 0) {
        gotExactIdMatch = await resolveCodesIntoCandidates(detectedCodes);
      }

      // 2B. 8-Digit Passcode ROI (bottom-left below border) with PSM 7 (SINGLE_LINE)
      if (!gotExactIdMatch) {
        setScanningUIState(true, 'Lettura Passcode 8 cifre...');
        const passcodeCanvas = preprocessTextROI(cardCanvas, ROI.PASSCODE, {
          scale: 2.8,
          invertMode: 'auto',
        });
        await worker.setParameters({
          tessedit_pageseg_mode: '7',
          tessedit_char_whitelist: '0123456789OILSBZGDQ ',
        });
        const passRes = await worker.recognize(passcodeCanvas);
        trace.passcodeRaw = (passRes?.data?.text || '').replace(/\s+/g, ' ').trim();
        const passcodes = extractPasscodeCandidates(trace.passcodeRaw);
        if (passcodes.length > 0) {
          gotExactIdMatch = await resolvePasscodesIntoCandidates(passcodes);
        }
      }

      // 2C. Card Title ROI (dual-polarity fallback for shiny silver/gold foil titles!)
      if (!gotExactIdMatch) {
        setScanningUIState(true, 'Lettura Titolo Carta...');
        await worker.setParameters({
          tessedit_pageseg_mode: '7',
          tessedit_char_whitelist: '',
        });

        const titleCanvasAuto = preprocessTextROI(cardCanvas, ROI.TITLE, {
          scale: 2.2,
          invertMode: 'auto',
        });
        const titleResAuto = await worker.recognize(titleCanvasAuto);
        let bestTitle = cleanCardTitleOCR(titleResAuto?.data?.text || '');
        let titleMatched = await resolveTitleIntoCandidates(bestTitle);

        // If auto polarity failed (e.g. tricky Ultra/Secret Rare specular foil), try explicit opposite polarity!
        if (!titleMatched) {
          const titleCanvasInv = preprocessTextROI(cardCanvas, ROI.TITLE, {
            scale: 2.2,
            invertMode: 'invert',
          });
          const titleResInv = await worker.recognize(titleCanvasInv);
          const invTitle = cleanCardTitleOCR(titleResInv?.data?.text || '');
          if (invTitle.length >= 3 && invTitle !== bestTitle) {
            const invHit = await resolveTitleIntoCandidates(invTitle);
            if (invHit || invTitle.length > bestTitle.length) {
              bestTitle = invTitle;
              titleMatched = invHit;
            }
          }
        }
        trace.titleRaw = bestTitle;
      }

      // 2D. Full-Frame Multi-Line Fallback (handles unaligned handheld shots OR 3:4 desk photos!)
      const bestConfSoFar = collected.reduce((m, c) => Math.max(m, c.confidence || 0), 0);
      if (!gotExactIdMatch && bestConfSoFar < 82 && !isAuto) {
        setScanningUIState(true, 'Scansione estesa intera immagine...');
        await worker.setParameters({
          tessedit_pageseg_mode: '6',
          tessedit_char_whitelist: '',
        });
        const fullSource = state.photoImage
          ? preprocessFullPhotoForOcr(state.photoImage, 1400)
          : preprocessFullPhotoForOcr(cardCanvas, 1000);
        const fullRes = await worker.recognize(fullSource);
        const fullText = fullRes?.data?.text || '';

        const fullCodes = extractSetCodeCandidates(fullText);
        if (fullCodes.length > 0) {
          trace.setCodeRaw = trace.setCodeRaw || fullCodes[0];
          gotExactIdMatch = await resolveCodesIntoCandidates(fullCodes);
        }

        if (!gotExactIdMatch) {
          const fullPass = extractPasscodeCandidates(fullText);
          if (fullPass.length > 0) {
            trace.passcodeRaw = trace.passcodeRaw || fullPass[0];
            gotExactIdMatch = await resolvePasscodesIntoCandidates(fullPass);
          }
        }

        if (!gotExactIdMatch) {
          const candidateLine = pickTitleLineFromFullText(fullText);
          if (candidateLine) {
            trace.titleRaw = candidateLine;
            await resolveTitleIntoCandidates(candidateLine);
          }
        }
      }
    }

    trace.elapsedMs = Math.round(performance.now() - t0);
    const merged = mergeCandidates(collected);
    applyScanResults(merged, trace);

    if (merged.length === 0 && !isAuto) {
      showToast('Nessuna carta riconosciuta. Prova ad avvicinare o usa la ricerca rapida sotto.', 'warning', 3200);
    }
  } catch (err) {
    console.error('[Scanner] Scan error:', err);
    if (!isAuto) {
      showToast('Errore durante la scansione. Riprova o digita il codice.', 'error');
    }
  } finally {
    state.isScanning = false;
    setScanningUIState(false);
  }
}

function applyScanResults(candidates, trace = null) {
  state.candidates = candidates;
  state.selectedCandidateIdx = 0;
  state.lastScanTrace = trace;

  if (candidates.length > 0) {
    const top = candidates[0];
    state.selectedPrintIdx = findPreferredPrintIndex(top.card, top.matchedSetCode);
  } else {
    state.selectedPrintIdx = 0;
  }

  renderResultsDrawer();
}

/* ==========================================================================
   Camera Control & Public pauseScanner() Export
   ========================================================================== */
async function startCamera() {
  if (!navigator.mediaDevices?.getUserMedia) {
    showToast(
      'Fotocamera live non disponibile (serve HTTPS su iPhone). Usa "Scatta Foto" qui sotto!',
      'warning',
      4500
    );
    return;
  }

  // Stop any previous stream before starting a fresh one
  stopCameraStreamOnly();
  clearPhotoPreview();

  const constraintsList = [
    {
      video: {
        facingMode: { ideal: 'environment' },
        width: { ideal: 2560 },
        height: { ideal: 1440 },
      },
      audio: false,
    },
    {
      video: {
        facingMode: { ideal: 'environment' },
        width: { ideal: 1920 },
        height: { ideal: 1080 },
      },
      audio: false,
    },
    { video: { facingMode: 'environment' }, audio: false },
    { video: true, audio: false },
  ];

  let stream = null;
  let lastError = null;
  for (const constraints of constraintsList) {
    try {
      stream = await navigator.mediaDevices.getUserMedia(constraints);
      break;
    } catch (err) {
      lastError = err;
    }
  }

  if (!stream) {
    console.error('[Scanner] getUserMedia failed:', lastError);
    const msg = lastError?.name === 'NotAllowedError'
      ? 'Permesso fotocamera negato. Abilitalo nelle impostazioni o usa "Scatta Foto".'
      : 'Fotocamera non accessibile. Usa il pulsante "Scatta Foto / Carica Immagine".';
    showToast(msg, 'error', 4200);
    updateCameraControlsUI();
    return;
  }

  const videoEl = state.container?.querySelector('#scanner-video');
  if (!videoEl) {
    stream.getTracks().forEach((t) => t.stop());
    return;
  }

  state.stream = stream;
  state.videoTrack = stream.getVideoTracks()[0] || null;
  state.cameraActive = true;
  state.torchOn = false;

  // Check flashlight / torch & hardware zoom/focus capabilities (crucial for iPhone Pro close-up focus!)
  state.zoomSupported = false;
  state.zoomCurrent = 1;
  try {
    const caps = state.videoTrack?.getCapabilities?.();
    state.torchSupported = Boolean(caps && caps.torch);

    if (caps?.focusMode && Array.isArray(caps.focusMode) && caps.focusMode.includes('continuous')) {
      state.videoTrack.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }).catch(() => {});
    }

    if (caps?.zoom && typeof caps.zoom === 'object' && caps.zoom.max > 1.2) {
      state.zoomSupported = true;
      state.zoomMin = caps.zoom.min || 1;
      state.zoomMax = Math.min(3, caps.zoom.max);
      // Default to 1.6x on iPhone so user can hold phone at ~20cm where the 1x lens focuses razor-sharp!
      const defaultZoom = Math.min(state.zoomMax, Math.max(state.zoomMin, 1.6));
      state.zoomCurrent = Number(defaultZoom.toFixed(1));
      state.videoTrack.applyConstraints({ advanced: [{ zoom: state.zoomCurrent }] }).catch(() => {});
    }
  } catch {
    state.torchSupported = false;
  }

  videoEl.srcObject = stream;
  videoEl.hidden = false;
  try {
    await videoEl.play();
  } catch (err) {
    console.warn('[Scanner] video.play() warning:', err);
  }

  updateCameraControlsUI();
}

function stopCameraStreamOnly() {
  if (state.autoScanTimer) {
    window.clearInterval(state.autoScanTimer);
    state.autoScanTimer = null;
  }
  state.autoScan = false;

  if (state.stream) {
    try {
      state.stream.getTracks().forEach((track) => track.stop());
    } catch {
      // Ignore track stop errors
    }
  }

  state.stream = null;
  state.videoTrack = null;
  state.cameraActive = false;
  state.torchSupported = false;
  state.torchOn = false;
  state.zoomSupported = false;
  state.zoomCurrent = 1;

  const videoEl = state.container?.querySelector('#scanner-video');
  if (videoEl) {
    videoEl.pause();
    videoEl.srcObject = null;
    videoEl.hidden = true;
  }
}

/**
 * Public export required by ARCHITECTURE.md — called by app.js whenever leaving
 * the Scanner tab or backgrounding the app to immediately release the camera.
 */
export function pauseScanner() {
  stopCameraStreamOnly();
  state.isScanning = false;
  setScanningUIState(false);
  updateCameraControlsUI();
}

async function toggleTorch() {
  if (!state.videoTrack || !state.torchSupported) return;
  const nextTorch = !state.torchOn;
  try {
    await state.videoTrack.applyConstraints({
      advanced: [{ torch: nextTorch }],
    });
    state.torchOn = nextTorch;
    updateCameraControlsUI();
  } catch (err) {
    console.warn('[Scanner] Torch toggle failed:', err);
    showToast('Torcia non supportata su questo obiettivo', 'warning');
  }
}

async function cycleCameraZoom() {
  if (!state.videoTrack || !state.zoomSupported) return;
  const steps = [1, 1.6, 2.2].filter((z) => z >= state.zoomMin && z <= state.zoomMax + 0.05);
  if (steps.length <= 1) return;
  const curIdx = steps.findIndex((z) => Math.abs(z - state.zoomCurrent) < 0.2);
  const nextZoom = Number(Math.min(state.zoomMax, steps[(curIdx + 1) % steps.length]).toFixed(1));
  try {
    await state.videoTrack.applyConstraints({
      advanced: [{ zoom: nextZoom }],
    });
    state.zoomCurrent = nextZoom;
    updateCameraControlsUI();
    showToast(`Zoom fotocamera: ${nextZoom}x (tieni l'iPhone a ~20 cm)`, 'info', 1800);
  } catch (err) {
    console.warn('[Scanner] Zoom apply failed:', err);
  }
}

function toggleAutoScan() {
  if (!state.cameraActive) {
    showToast('Avvia prima la fotocamera per usare Auto-Scan', 'info');
    return;
  }

  state.autoScan = !state.autoScan;
  if (state.autoScanTimer) {
    window.clearInterval(state.autoScanTimer);
    state.autoScanTimer = null;
  }

  if (state.autoScan) {
    state.lastAutoArtHash = null;
    runHybridScan({ isAuto: true });
    state.autoScanTimer = window.setInterval(() => {
      if (state.cameraActive && state.autoScan && !state.isScanning && !document.hidden) {
        runHybridScan({ isAuto: true });
      }
    }, 1800);
    showToast('Auto-Scan attivo (ogni 1.8s)', 'info', 2000);
  }

  updateCameraControlsUI();
}

function clearPhotoPreview() {
  if (state.photoPreviewUrl) {
    URL.revokeObjectURL(state.photoPreviewUrl);
    state.photoPreviewUrl = null;
  }
  state.photoImage = null;
  const previewEl = state.container?.querySelector('#scanner-photo-preview');
  if (previewEl) {
    previewEl.src = '';
    previewEl.hidden = true;
  }
}

async function handleImageFile(file) {
  if (!file || !file.type.startsWith('image/')) return;

  stopCameraStreamOnly();
  clearPhotoPreview();

  const objectUrl = URL.createObjectURL(file);
  state.photoPreviewUrl = objectUrl;

  const img = new Image();
  img.onload = () => {
    state.photoImage = img;
    const previewEl = state.container?.querySelector('#scanner-photo-preview');
    if (previewEl) {
      previewEl.src = objectUrl;
      previewEl.hidden = false;
    }
    updateCameraControlsUI();
    runHybridScan({ isAuto: false });
  };
  img.onerror = () => {
    clearPhotoPreview();
    showToast('Impossibile leggere questa immagine', 'error');
  };
  img.src = objectUrl;
}

/* ==========================================================================
   Inline Quick-Fix Search ("Non è questa? Digita codice/nome")
   ========================================================================== */
async function runQuickFixLookup(rawQuery) {
  const query = String(rawQuery || '').trim();
  if (query.length < 2) return;

  setScanningUIState(true, `Ricerca "${query}"...`);
  try {
    let cards = [];
    const normCode = normalizeSetCode(query);
    const isPasscode = /^\d{7,8}$/.test(query);

    if (normCode || isPasscode) {
      cards = await api.lookupByCodeOrPasscode(query);
    }

    if (!cards || cards.length === 0) {
      const res = await api.searchCards({ q: query, limit: 8 });
      cards = Array.isArray(res?.data) ? res.data : [];
    }

    if (cards.length === 0) {
      showToast(`Nessuna carta trovata per "${query}"`, 'warning');
      return;
    }

    const candidates = cards.slice(0, 6).map((card, idx) => ({
      card,
      confidence: Math.max(70, 99 - idx * 4),
      priority: 4,
      method: normCode ? `Codice ${normCode.raw}` : (isPasscode ? `Passcode ${query}` : 'Ricerca Rapida'),
      matchedSetCode: normCode && !normCode.isPrefixOnly ? normCode.raw : null,
    }));

    applyScanResults(candidates, null);
  } catch (err) {
    console.error('[Scanner] Quick-fix lookup failed:', err);
    showToast('Errore durante la ricerca rapida', 'error');
  } finally {
    setScanningUIState(false);
  }
}

/* ==========================================================================
   Collection Mutations (+1 Add & Session History Undo)
   ========================================================================== */
async function addActiveCandidateToCollection() {
  const candidate = state.candidates[state.selectedCandidateIdx];
  if (!candidate?.card) return;

  const card = candidate.card;
  const prints = getCardPrintsList(card);
  const setEntry = prints[state.selectedPrintIdx] || prints[0] || null;

  try {
    await store.adjustCard({
      card,
      setEntry,
      quantityDelta: 1,
      condition: state.selectedCondition,
      edition: '1st',
      language: state.selectedLanguage,
    });

    playAddChime();
    const newTotal = store.getCardTotalQty(card.id);
    const setCodeLabel = setEntry?.set_code ? ` · ${setEntry.set_code}` : '';
    showToast(`Aggiunta: ${card.name}${setCodeLabel} (ora ${newTotal}x)`, 'success', 2600);

    state.sessionHistory.unshift({
      uid: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      card,
      setEntry,
      condition: state.selectedCondition,
      language: state.selectedLanguage,
      time: new Date().toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
      undone: false,
    });
    if (state.sessionHistory.length > 25) {
      state.sessionHistory.pop();
    }

    renderResultsDrawer();
    renderSessionHistory();
  } catch (err) {
    console.error('[Scanner] Failed to add card:', err);
    showToast('Errore nel salvataggio della carta', 'error');
  }
}

async function undoHistoryItem(uid) {
  const item = state.sessionHistory.find((entry) => entry.uid === uid);
  if (!item || item.undone) return;

  try {
    await store.adjustCard({
      card: item.card,
      setEntry: item.setEntry,
      quantityDelta: -1,
      condition: item.condition,
      edition: '1st',
      language: item.language,
    });
    item.undone = true;
    showToast(`Rimossa 1x ${item.card.name}`, 'info', 2200);
    renderResultsDrawer();
    renderSessionHistory();
  } catch (err) {
    console.error('[Scanner] Undo failed:', err);
    showToast('Impossibile annullare', 'error');
  }
}

/* ==========================================================================
   UI Rendering & Synchronization
   ========================================================================== */
function updateOcrStatusUI() {
  const pill = state.container?.querySelector('#scanner-ocr-pill');
  if (!pill) return;

  pill.dataset.status = state.ocrStatus;
  const labelMap = {
    idle: 'OCR: Pronto al primo scan',
    loading: 'OCR: Caricamento motore...',
    ready: 'OCR: Motore pronto ✓',
    offline: 'OCR: Offline (Match Visivo attivo)',
  };
  pill.textContent = labelMap[state.ocrStatus] || labelMap.idle;
}

function updateSetLockStatusUI() {
  const wrap = state.container?.querySelector('#scanner-index-status');
  if (!wrap) return;

  if (!state.lockedSetName) {
    wrap.hidden = true;
    wrap.innerHTML = '';
    return;
  }

  wrap.hidden = false;
  const { done, total, ready } = state.indexingProgress;
  const pct = total > 0 ? Math.round((done / total) * 100) : 0;

  if (ready) {
    wrap.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
        <span class="text-emerald" style="font-weight:700;">⚡ Turbo-Visual attivo: ${done} artwork indicizzati (&lt;20ms)</span>
        <span class="text-muted">${escapeHtml(state.lockedSetName)}</span>
      </div>
    `;
  } else {
    wrap.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
        <span>Indicizzazione visiva dHash: <strong>${done}/${total || '...'}</strong> carte</span>
        <span>${pct}%</span>
      </div>
      <div class="progress-track"><div class="progress-fill" style="width:${pct}%"></div></div>
    `;
  }
}

function setScanningUIState(scanning, hintText = '') {
  const viewport = state.container?.querySelector('#scanner-viewport');
  const shutterBtn = state.container?.querySelector('#btn-scan-now');
  const hintEl = state.container?.querySelector('#scanner-hud-hint');

  if (viewport) {
    viewport.classList.toggle('is-scanning', Boolean(scanning));
  }
  if (shutterBtn) {
    shutterBtn.disabled = Boolean(scanning);
    shutterBtn.innerHTML = scanning
      ? '<span>⏳ Scansione in corso...</span>'
      : '<span>📷 Scansiona Carta</span>';
  }
  if (hintEl) {
    if (hintText) {
      hintEl.textContent = hintText;
    } else if (state.autoScan) {
      hintEl.textContent = 'Auto-Scan attivo · Inquadra una nuova carta';
    } else if (state.cameraActive) {
      hintEl.textContent = 'Tieni a ~20 cm (ben a fuoco!) nel mirino e premi Scansiona';
    } else if (state.photoImage) {
      hintEl.textContent = 'Foto caricata · Premi Scansiona per rianalizzare';
    } else {
      hintEl.textContent = 'Avvia fotocamera o scatta una foto';
    }
  }
}

function updateCameraControlsUI() {
  if (!state.container) return;

  const placeholder = state.container.querySelector('#scanner-placeholder');
  const overlay = state.container.querySelector('#scanner-overlay');
  const viewport = state.container.querySelector('#scanner-viewport');
  const toggleCamBtn = state.container.querySelector('#btn-toggle-camera');
  const torchBtn = state.container.querySelector('#btn-toggle-torch');
  const zoomBtn = state.container.querySelector('#btn-cycle-zoom');
  const autoBtn = state.container.querySelector('#btn-toggle-autoscan');
  const liveBadge = state.container.querySelector('#scanner-live-badge');

  const hasSource = state.cameraActive || Boolean(state.photoImage);

  if (placeholder) placeholder.hidden = hasSource;
  if (overlay) overlay.hidden = !state.cameraActive;
  if (viewport) viewport.classList.toggle('is-autoscan', state.autoScan);

  if (toggleCamBtn) {
    toggleCamBtn.textContent = state.cameraActive ? '⏹ Ferma Camera' : '▶ Avvia Fotocamera';
    toggleCamBtn.classList.toggle('btn-danger', state.cameraActive);
    toggleCamBtn.classList.toggle('btn-outline', !state.cameraActive);
  }

  if (torchBtn) {
    torchBtn.hidden = !state.cameraActive || !state.torchSupported;
    torchBtn.classList.toggle('btn-primary', state.torchOn);
    torchBtn.textContent = state.torchOn ? '🔦 Flash ON' : '🔦 Flash';
  }

  if (zoomBtn) {
    zoomBtn.hidden = !state.cameraActive || !state.zoomSupported;
    zoomBtn.textContent = `🔍 ${state.zoomCurrent}x`;
  }

  if (autoBtn) {
    autoBtn.disabled = !state.cameraActive;
    autoBtn.classList.toggle('btn-primary', state.autoScan);
    autoBtn.classList.toggle('btn-outline', !state.autoScan);
    autoBtn.textContent = state.autoScan ? '⚡ Auto-Scan ON' : '⚡ Auto-Scan';
  }

  if (liveBadge) {
    if (state.cameraActive) {
      liveBadge.textContent = state.autoScan ? '● LIVE · AUTO' : '● CAMERA LIVE';
      liveBadge.style.color = '#34d399';
    } else if (state.photoImage) {
      liveBadge.textContent = '🖼 FOTO STATICA';
      liveBadge.style.color = '#f7d774';
    } else {
      liveBadge.textContent = '○ IN ATTESA';
      liveBadge.style.color = '#94a3b8';
    }
  }

  setScanningUIState(state.isScanning);
}

function populateSetDropdown(filterText = '') {
  const selectEl = state.container?.querySelector('#scanner-set-select');
  if (!selectEl) return;

  const q = filterText.trim().toLowerCase();
  const folders = store.getFolders?.() || [];
  const filteredFolders = q
    ? folders.filter((f) =>
        String(f.setName || '').toLowerCase().includes(q) ||
        String(f.setCode || '').toLowerCase().includes(q)
      )
    : folders;

  const folderNameSet = new Set(
    filteredFolders.map((f) => String(f.setName || '').trim().toLowerCase())
  );

  const filteredSets = (q
    ? state.allSets.filter((s) =>
        String(s.set_name || '').toLowerCase().includes(q) ||
        String(s.set_code || '').toLowerCase().includes(q)
      )
    : state.allSets
  ).filter((s) => !folderNameSet.has(String(s.set_name || '').trim().toLowerCase()));

  const parts = [
    `<option value="">🌐 Riconoscimento Globale (Tutte le carte)</option>`,
  ];

  if (filteredFolders.length > 0) {
    const folderOpts = filteredFolders
      .map((f) => {
        const code = f.setCode ? `[${escapeHtml(f.setCode)}] ` : '';
        const selected = f.setName === state.lockedSetName ? ' selected' : '';
        return `<option value="${escapeHtml(f.setName)}"${selected}>📁 ${code}${escapeHtml(f.setName)}</option>`;
      })
      .join('');
    parts.push(`<optgroup label="📁 Le Cartelle di Alfredo">${folderOpts}</optgroup>`);
  }

  if (filteredSets.length > 0) {
    const setOpts = filteredSets
      .slice(0, 300)
      .map((s) => {
        const code = s.set_code ? `[${escapeHtml(s.set_code)}] ` : '';
        const count = s.num_of_cards ? ` (${s.num_of_cards})` : '';
        const selected = s.set_name === state.lockedSetName ? ' selected' : '';
        return `<option value="${escapeHtml(s.set_name)}"${selected}>${code}${escapeHtml(s.set_name)}${count}</option>`;
      })
      .join('');
    parts.push(`<optgroup label="🌐 Tutte le Espansioni">${setOpts}</optgroup>`);
  }

  selectEl.innerHTML = parts.join('');
}

function renderResultsDrawer() {
  const host = state.container?.querySelector('#scanner-results-host');
  if (!host) return;

  if (state.candidates.length === 0) {
    const emptyTraceHtml = state.lastScanTrace
      ? `
        <div class="scanner-ocr-trace" style="margin-top:12px;">
          <span><strong>Tempo:</strong> ${state.lastScanTrace.elapsedMs}ms</span>
          ${state.lastScanTrace.setCodeRaw ? `<span><strong>OCR Set:</strong> ${escapeHtml(state.lastScanTrace.setCodeRaw)}</span>` : '<span><strong>OCR Set:</strong> —</span>'}
          ${state.lastScanTrace.passcodeRaw ? `<span><strong>OCR ID:</strong> ${escapeHtml(state.lastScanTrace.passcodeRaw)}</span>` : '<span><strong>OCR ID:</strong> —</span>'}
          ${state.lastScanTrace.titleRaw ? `<span><strong>OCR Titolo:</strong> ${escapeHtml(state.lastScanTrace.titleRaw)}</span>` : '<span><strong>OCR Titolo:</strong> —</span>'}
        </div>
      `
      : '';
    host.innerHTML = `
      <div class="empty-state" style="padding: 26px 16px;">
        <div style="font-size:1.7rem;">🃏</div>
        <h3>Pronto a riconoscere la tua carta</h3>
        <p>Tieni il telefono a <strong>~20 cm</strong> per una messa a fuoco nitida sul codice carta, oppure usa <strong>📸 Scatta Foto</strong> (usa la macro nativa dell'iPhone!).</p>
        ${emptyTraceHtml}
      </div>
    `;
    return;
  }

  const active = state.candidates[state.selectedCandidateIdx] || state.candidates[0];
  const card = active.card;
  const prints = getCardPrintsList(card);
  const activePrint = prints[state.selectedPrintIdx] || prints[0];
  const rarityInfo = getRarityInfo(activePrint?.set_rarity || 'Common');
  const ownedQty = store.getCardTotalQty(card.id);
  const folderStatus = store.getCardFolderStatus?.(card);
  const priceEur = getCardPriceEur(card, activePrint);
  const imgUrl = getCardImageUrl(card.id, 'small', true);
  const fallbackImgUrl = getDirectCardImageUrl(card.id, 'small');
  const confClass = active.confidence >= 80 ? '' : 'medium';

  const folderVerdictHtml = folderStatus?.inFolders?.length > 0
    ? `
      <div class="folder-verdict-bar" aria-label="Verdetto Cartelle di Alfredo">
        ${folderStatus.inFolders
          .map((f) => {
            if (!f.isMissing) {
              return `<button type="button" class="folder-pill-owned" data-pick-folder-set="${escapeHtml(f.setName)}" title="Seleziona stampa di ${escapeHtml(f.setName)}">🟢 GIÀ PRESENTE nella cartella ${escapeHtml(f.setName)} (${f.ownedQty}x)</button>`;
            }
            return `<button type="button" class="folder-pill-missing" data-pick-folder-set="${escapeHtml(f.setName)}" title="Seleziona stampa mancante di ${escapeHtml(f.setName)}">🟡 TI MANCA nella cartella ${escapeHtml(f.setName)}!</button>`;
          })
          .join('')}
      </div>
    `
    : '';

  const printOptionsHtml = prints
    .map((p, idx) => {
      const r = getRarityInfo(p.set_rarity);
      const code = p.set_code || 'N/D';
      const setLabel = p.set_name || 'Set';
      const selected = idx === state.selectedPrintIdx ? ' selected' : '';
      return `<option value="${idx}"${selected}>${escapeHtml(code)} · ${escapeHtml(r.short)} (${escapeHtml(p.set_rarity || 'Common')}) — ${escapeHtml(setLabel)}</option>`;
    })
    .join('');

  const langOptionsHtml = LANGUAGES.map(
    (l) => `<option value="${l.code}"${l.code === state.selectedLanguage ? ' selected' : ''}>${escapeHtml(l.label)}</option>`
  ).join('');

  const condOptionsHtml = CONDITIONS.map(
    (c) => `<option value="${c.code}"${c.code === state.selectedCondition ? ' selected' : ''}>${escapeHtml(c.label)}</option>`
  ).join('');

  const runnerUpsHtml = state.candidates.length > 1
    ? `
      <div class="scanner-candidates">
        <span class="text-muted" style="font-size:0.75rem;font-weight:700;text-transform:uppercase;letter-spacing:0.05em;">
          Altre possibili carte (${state.candidates.length})
        </span>
        <div class="scanner-candidates-list">
          ${state.candidates
            .map((cand, idx) => {
              const cImg = getCardImageUrl(cand.card.id, 'small', true);
              const cFallback = getDirectCardImageUrl(cand.card.id, 'small');
              return `
                <button type="button" class="scanner-candidate-chip${idx === state.selectedCandidateIdx ? ' active' : ''}" data-pick-candidate="${idx}">
                  <img src="${escapeHtml(cImg)}" onerror="this.onerror=null;this.src='${escapeHtml(cFallback)}'" alt="">
                  <span class="scanner-candidate-text">
                    <span class="scanner-candidate-name">${escapeHtml(cand.card.name)}</span>
                    <span class="scanner-candidate-sub">${escapeHtml(cand.method)} · ${cand.confidence}%</span>
                  </span>
                </button>
              `;
            })
            .join('')}
        </div>
      </div>
    `
    : '';

  const traceHtml = state.lastScanTrace
    ? `
      <div class="scanner-ocr-trace">
        <span><strong>Tempo:</strong> ${state.lastScanTrace.elapsedMs}ms</span>
        ${state.lastScanTrace.visualTop ? `<span><strong>Visivo:</strong> ${escapeHtml(state.lastScanTrace.visualTop)}</span>` : ''}
        ${state.lastScanTrace.setCodeRaw ? `<span><strong>OCR Set:</strong> ${escapeHtml(state.lastScanTrace.setCodeRaw)}</span>` : ''}
        ${state.lastScanTrace.passcodeRaw ? `<span><strong>OCR ID:</strong> ${escapeHtml(state.lastScanTrace.passcodeRaw)}</span>` : ''}
        ${state.lastScanTrace.titleRaw ? `<span><strong>OCR Titolo:</strong> ${escapeHtml(state.lastScanTrace.titleRaw)}</span>` : ''}
      </div>
    `
    : '';

  host.innerHTML = `
    <div class="scanner-result-hero">
      ${folderVerdictHtml}
      <div class="scanner-match-top">
        <img
          src="${escapeHtml(imgUrl)}"
          onerror="this.onerror=null;this.src='${escapeHtml(fallbackImgUrl)}'"
          alt="${escapeHtml(card.name)}"
          class="scanner-match-thumb"
          id="btn-match-thumb-details"
        >
        <div class="scanner-match-info">
          <div style="display:flex;flex-wrap:wrap;align-items:center;gap:6px;">
            <span class="confidence-badge ${confClass}">✓ ${escapeHtml(active.method)} · ${active.confidence}%</span>
            ${ownedQty > 0 ? `<span class="qty-badge">Possedute: ${ownedQty}x</span>` : `<span class="chip" style="min-height:24px;padding:0 8px;font-size:0.72rem;">Mancante</span>`}
          </div>
          <div class="scanner-match-name">${escapeHtml(card.name)}</div>
          <div class="scanner-match-meta">
            <span class="rarity-badge ${rarityInfo.css}">${escapeHtml(rarityInfo.short)}</span>
            ${activePrint?.set_code ? `<span class="mono">${escapeHtml(activePrint.set_code)}</span>` : ''}
            ${priceEur > 0 ? `<span class="text-gold" style="font-weight:700;">${formatEur(priceEur)}</span>` : ''}
          </div>
        </div>
      </div>

      <div class="scanner-print-controls">
        <select id="scanner-print-select" class="select" aria-label="Seleziona stampa e rarità">
          ${printOptionsHtml}
        </select>
        <div class="scanner-print-subrow">
          <select id="scanner-lang-select" class="select" aria-label="Lingua carta">${langOptionsHtml}</select>
          <select id="scanner-cond-select" class="select" aria-label="Condizione carta">${condOptionsHtml}</select>
        </div>
      </div>

      <div class="scanner-cta-row">
        <button type="button" class="btn btn-success scanner-add-cta" id="btn-scanner-add-one">
          <span>＋1 Aggiungi alla Collezione</span>
        </button>
        <button type="button" class="btn btn-outline" id="btn-scanner-card-details">
          Dettagli
        </button>
      </div>

      ${runnerUpsHtml}
      ${traceHtml}
    </div>
  `;

  // Wire drawer controls
  host.querySelector('#scanner-print-select')?.addEventListener('change', (e) => {
    state.selectedPrintIdx = Number(e.target.value) || 0;
    renderResultsDrawer();
  });

  host.querySelector('#scanner-lang-select')?.addEventListener('change', (e) => {
    state.selectedLanguage = e.target.value || 'IT';
  });

  host.querySelector('#scanner-cond-select')?.addEventListener('change', (e) => {
    state.selectedCondition = e.target.value || 'NM';
  });

  host.querySelector('#btn-scanner-add-one')?.addEventListener('click', addActiveCandidateToCollection);

  const openDetails = () => {
    openCardModal(card, {
      preferredSetName: activePrint?.set_name || state.lockedSetName || null,
      preferredSetCode: activePrint?.set_code || active.matchedSetCode || null,
      preferredRarity: activePrint?.set_rarity || null,
    });
  };
  host.querySelector('#btn-scanner-card-details')?.addEventListener('click', openDetails);
  host.querySelector('#btn-match-thumb-details')?.addEventListener('click', openDetails);

  host.querySelectorAll('[data-pick-folder-set]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const targetSet = String(btn.dataset.pickFolderSet || '').toLowerCase();
      if (!targetSet) return;
      const idx = prints.findIndex((p) => String(p.set_name || '').toLowerCase() === targetSet);
      if (idx >= 0 && idx !== state.selectedPrintIdx) {
        state.selectedPrintIdx = idx;
        renderResultsDrawer();
      }
    });
  });

  host.querySelectorAll('[data-pick-candidate]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.dataset.pickCandidate) || 0;
      state.selectedCandidateIdx = idx;
      const picked = state.candidates[idx];
      state.selectedPrintIdx = findPreferredPrintIndex(picked.card, picked.matchedSetCode);
      renderResultsDrawer();
    });
  });
}

function renderSessionHistory() {
  const host = state.container?.querySelector('#scanner-history-host');
  if (!host) return;

  if (state.sessionHistory.length === 0) {
    host.innerHTML = '';
    return;
  }

  host.innerHTML = `
    <div class="panel scanner-history">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
        <h3 class="section-title">Ultime carte scansionate (${state.sessionHistory.filter((i) => !i.undone).length})</h3>
        <button type="button" class="btn btn-ghost btn-sm" id="btn-clear-scan-history">Pulisci lista</button>
      </div>
      <div class="scanner-history-list">
        ${state.sessionHistory
          .map((item) => {
            const r = getRarityInfo(item.setEntry?.set_rarity || 'Common');
            const img = getCardImageUrl(item.card.id, 'small', true);
            const fallback = getDirectCardImageUrl(item.card.id, 'small');
            return `
              <div class="scanner-history-item" style="${item.undone ? 'opacity:0.48;' : ''}">
                <img src="${escapeHtml(img)}" onerror="this.onerror=null;this.src='${escapeHtml(fallback)}'" alt="">
                <div class="scanner-history-body">
                  <div class="scanner-history-name">${escapeHtml(item.card.name)}</div>
                  <div class="scanner-history-meta">
                    <span class="rarity-badge ${r.css}">${escapeHtml(r.short)}</span>
                    ${item.setEntry?.set_code ? `<span class="mono">${escapeHtml(item.setEntry.set_code)}</span>` : ''}
                    <span>${escapeHtml(item.language)} · ${escapeHtml(item.condition)}</span>
                    <span class="text-muted">${escapeHtml(item.time)}</span>
                  </div>
                </div>
                ${
                  item.undone
                    ? `<span class="text-muted" style="font-size:0.75rem;font-weight:700;">Annullata</span>`
                    : `<button type="button" class="btn btn-danger btn-sm" data-undo-scan="${escapeHtml(item.uid)}">-1 Annulla</button>`
                }
              </div>
            `;
          })
          .join('')}
      </div>
    </div>
  `;

  host.querySelector('#btn-clear-scan-history')?.addEventListener('click', () => {
    state.sessionHistory = [];
    renderSessionHistory();
  });

  host.querySelectorAll('[data-undo-scan]').forEach((btn) => {
    btn.addEventListener('click', () => undoHistoryItem(btn.dataset.undoScan));
  });
}

async function ensureSetsLoaded() {
  if (state.setsLoaded) return;
  try {
    const sets = await api.getSets();
    state.allSets = Array.isArray(sets) ? sets : [];
    state.setsLoaded = true;
    populateSetDropdown(state.container?.querySelector('#scanner-set-filter')?.value || '');
  } catch (err) {
    console.warn('[Scanner] Could not load sets list:', err);
  }
}

/* ==========================================================================
   Public Mount Entry Point
   ========================================================================== */
export function initScannerView(containerEl) {
  if (!containerEl) return;
  state.container = containerEl;

  containerEl.innerHTML = `
    <div class="scanner-shell">
      <div class="scanner-header">
        <div>
          <h1 class="view-title">Scanner Fotocamera</h1>
          <div class="text-secondary" style="font-size:0.84rem;margin-top:2px;">
            Riconoscimento ibrido 3 livelli: Codice Set + Passcode + Titolo OCR + Match Visivo Artwork
          </div>
        </div>
        <div class="scanner-header-badges">
          <span class="scanner-engine-pill" id="scanner-ocr-pill" data-status="idle">OCR: Pronto al primo scan</span>
          <button type="button" class="btn btn-ghost btn-sm" id="btn-toggle-sound" title="Suono feedback">
            🔔 Suono ON
          </button>
        </div>
      </div>

      <!-- Optional Turbo-Visual Expansion Lock -->
      <div class="scanner-setlock-bar">
        <div class="scanner-setlock-top">
          <div class="scanner-setlock-title">
            <span>⚡ Blocca su Espansione (Turbo-Visual Mode)</span>
          </div>
          <span class="text-muted" style="font-size:0.75rem;">
            Consigliato quando spacchetti o cataloghi un raccoglitore (anti-riflesso foil)
          </span>
        </div>
        <div class="scanner-setlock-controls">
          <input
            type="search"
            id="scanner-set-filter"
            class="input"
            placeholder="Filtra espansione (es. RA01, LOB...)"
            autocomplete="off"
          >
          <select id="scanner-set-select" class="select" aria-label="Seleziona espansione per blocco visivo">
            <option value="">🌐 Riconoscimento Globale (Tutte le carte)</option>
          </select>
        </div>
        <div class="scanner-index-status" id="scanner-index-status" hidden></div>
      </div>

      <div class="scanner-layout">
        <!-- Left / Top: Camera Viewfinder Stage -->
        <div class="panel scanner-stage-card">
          <div class="scanner-viewport" id="scanner-viewport">
            <video id="scanner-video" class="scanner-video" playsinline muted autoplay hidden></video>
            <img id="scanner-photo-preview" class="scanner-photo-preview" alt="Anteprima carta" hidden>

            <!-- Floating Top HUD -->
            <div class="scanner-hud-top">
              <span class="scanner-hud-pill" id="scanner-live-badge">○ IN ATTESA</span>
              <div style="display:flex;gap:6px;align-items:center;">
                <button type="button" class="btn btn-sm btn-outline" id="btn-cycle-zoom" hidden>🔍 1.6x</button>
                <button type="button" class="btn btn-sm btn-outline" id="btn-toggle-torch" hidden>🔦 Flash</button>
              </div>
            </div>

            <!-- 59:86 Yu-Gi-Oh! Card Alignment Overlay -->
            <div class="scanner-overlay" id="scanner-overlay" hidden>
              <div class="scanner-frame" id="scanner-frame">
                <span class="scanner-corner tl"></span>
                <span class="scanner-corner tr"></span>
                <span class="scanner-corner bl"></span>
                <span class="scanner-corner br"></span>

                <div class="roi-box roi-title" data-label="Titolo"></div>
                <div class="roi-box roi-artwork" data-label="Artwork"></div>
                <div class="roi-box roi-setcode" data-label="Set Code"></div>
                <div class="roi-box roi-passcode" data-label="Passcode"></div>

                <div class="scanner-laser"></div>
              </div>
            </div>

            <!-- Camera Off Placeholder -->
            <div class="scanner-placeholder" id="scanner-placeholder">
              <div class="scanner-placeholder-icon" aria-hidden="true">
                <svg width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M4 7V5a2 2 0 0 1 2-2h2"/>
                  <path d="M16 3h2a2 2 0 0 1 2 2v2"/>
                  <path d="M20 17v2a2 2 0 0 1-2 2h-2"/>
                  <path d="M8 21H6a2 2 0 0 1-2-2v-2"/>
                  <circle cx="12" cy="12" r="3.2"/>
                </svg>
              </div>
              <h3>Inquadra una carta Yu-Gi-Oh!</h3>
              <p>Attiva la fotocamera posteriore dell'iPhone o scatta/carica una foto dal dispositivo.</p>
              <div class="scanner-placeholder-actions">
                <button type="button" class="btn btn-primary" id="btn-placeholder-start">
                  📷 Avvia Fotocamera
                </button>
                <label class="btn btn-outline" for="scanner-file-capture">
                  📸 Scatta Foto
                </label>
              </div>
            </div>

            <div class="scanner-hud-hint" id="scanner-hud-hint">
              Avvia fotocamera o scatta una foto
            </div>
          </div>

          <!-- Hidden File Inputs (iOS Native Camera Capture + Gallery/Desktop Upload) -->
          <input type="file" id="scanner-file-capture" accept="image/*" capture="environment" hidden>
          <input type="file" id="scanner-file-upload" accept="image/*" hidden>

          <!-- Primary Camera Action Bar -->
          <div class="scanner-actions">
            <button type="button" class="btn btn-primary scanner-shutter-btn" id="btn-scan-now">
              <span>📷 Scansiona Carta</span>
            </button>
            <button type="button" class="btn btn-outline" id="btn-toggle-autoscan" disabled>
              ⚡ Auto-Scan
            </button>
            <button type="button" class="btn btn-outline" id="btn-toggle-camera">
              ▶ Avvia Fotocamera
            </button>
            <label class="btn btn-outline btn-sm" for="scanner-file-capture" title="Scatta foto con fotocamera nativa">
              📸 Scatta Foto
            </label>
            <label class="btn btn-ghost btn-sm" for="scanner-file-upload" title="Carica immagine da galleria o PC">
              🖼 Galleria / File
            </label>
          </div>
        </div>

        <!-- Right / Bottom: Instant Match Drawer + Inline Quick-Fix + Session History -->
        <div class="scanner-drawer">
          <div id="scanner-results-host"></div>

          <!-- Inline Quick-Fix Manual Lookup -->
          <form class="scanner-quickfix" id="scanner-quickfix-form">
            <label for="scanner-quickfix-input" style="font-size:0.78rem;font-weight:700;color:var(--text-secondary);">
              Non è questa? Digita codice set, passcode o nome qui:
            </label>
            <div class="scanner-quickfix-row">
              <input
                type="search"
                id="scanner-quickfix-input"
                class="input"
                placeholder="Es. RA01-IT008, 89631139, Drago Bianco..."
                autocomplete="off"
              >
              <button type="submit" class="btn btn-outline">Trova</button>
            </div>
          </form>

          <div id="scanner-history-host"></div>
        </div>
      </div>
    </div>
  `;

  // Bind UI events
  containerEl.querySelector('#btn-placeholder-start')?.addEventListener('click', startCamera);
  containerEl.querySelector('#btn-toggle-camera')?.addEventListener('click', () => {
    if (state.cameraActive) {
      pauseScanner();
    } else {
      startCamera();
    }
  });
  containerEl.querySelector('#btn-toggle-torch')?.addEventListener('click', toggleTorch);
  containerEl.querySelector('#btn-cycle-zoom')?.addEventListener('click', cycleCameraZoom);
  containerEl.querySelector('#btn-toggle-autoscan')?.addEventListener('click', toggleAutoScan);
  containerEl.querySelector('#btn-scan-now')?.addEventListener('click', () => runHybridScan({ isAuto: false }));

  containerEl.querySelector('#btn-toggle-sound')?.addEventListener('click', (e) => {
    state.soundEnabled = !state.soundEnabled;
    e.currentTarget.textContent = state.soundEnabled ? '🔔 Suono ON' : '🔕 Suono OFF';
  });

  const handleFileInput = (e) => {
    const file = e.target.files?.[0];
    if (file) handleImageFile(file);
    e.target.value = '';
  };
  containerEl.querySelector('#scanner-file-capture')?.addEventListener('change', handleFileInput);
  containerEl.querySelector('#scanner-file-upload')?.addEventListener('change', handleFileInput);

  // Drag & drop photo onto viewfinder (handy on PC!)
  const viewportEl = containerEl.querySelector('#scanner-viewport');
  if (viewportEl) {
    viewportEl.addEventListener('dragover', (e) => {
      e.preventDefault();
      viewportEl.style.borderColor = 'var(--gold-bright)';
    });
    viewportEl.addEventListener('dragleave', () => {
      viewportEl.style.borderColor = '';
    });
    viewportEl.addEventListener('drop', (e) => {
      e.preventDefault();
      viewportEl.style.borderColor = '';
      const file = e.dataTransfer?.files?.[0];
      if (file) handleImageFile(file);
    });
  }

  // Expansion filter & lock selector
  const setFilterInput = containerEl.querySelector('#scanner-set-filter');
  const setSelectEl = containerEl.querySelector('#scanner-set-select');

  setFilterInput?.addEventListener('focus', ensureSetsLoaded);
  setSelectEl?.addEventListener('focus', ensureSetsLoaded);
  setFilterInput?.addEventListener('input', (e) => {
    populateSetDropdown(e.target.value || '');
  });
  setSelectEl?.addEventListener('change', (e) => {
    indexLockedExpansion(e.target.value || '');
  });

  // Inline quick-fix form
  const quickFixForm = containerEl.querySelector('#scanner-quickfix-form');
  const quickFixInput = containerEl.querySelector('#scanner-quickfix-input');
  quickFixForm?.addEventListener('submit', (e) => {
    e.preventDefault();
    runQuickFixLookup(quickFixInput?.value || '');
  });

  // Refresh owned counts in drawer whenever collection changes externally
  vaultBus.on(VAULT_EVENTS.COLLECTION_UPDATED, () => {
    if (state.candidates.length > 0) {
      renderResultsDrawer();
    }
  });

  // Keep Alfredo's folders synced in both dropdown and active scan result verdict
  vaultBus.on(VAULT_EVENTS.FOLDERS_UPDATED, () => {
    populateSetDropdown(state.container?.querySelector('#scanner-set-filter')?.value || '');
    if (state.candidates.length > 0) {
      renderResultsDrawer();
    }
  });

  const prof = store.getProfile?.();
  if (prof) {
    state.selectedLanguage = prof.defaultLanguage || state.selectedLanguage;
    state.selectedCondition = prof.defaultCondition || state.selectedCondition;
  }
  populateSetDropdown('');

  // Preload sets list quietly when user opens Scanner tab
  vaultBus.on(VAULT_EVENTS.NAVIGATE, (detail = {}) => {
    if (detail.tabId === 'scanner') {
      ensureSetsLoaded();
    }
  });

  // Load sets lazily in background
  window.setTimeout(ensureSetsLoaded, 600);

  updateOcrStatusUI();
  updateCameraControlsUI();
  renderResultsDrawer();
  renderSessionHistory();
}
