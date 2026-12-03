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

// Normalized Yu-Gi-Oh! card dimensions (59mm x 86mm aspect ratio)
const CARD_W = 590;
const CARD_H = 860;

// Anatomical ROIs on a standard Yu-Gi-Oh! card (fractions of card width/height)
const ROI = Object.freeze({
  TITLE: { x: 0.06, y: 0.05, w: 0.76, h: 0.09 },
  ARTWORK: { x: 0.12, y: 0.18, w: 0.76, h: 0.44 },
  SETCODE: { x: 0.52, y: 0.61, w: 0.41, h: 0.08 },
  PASSCODE: { x: 0.04, y: 0.91, w: 0.38, h: 0.07 },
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
   Foil-Resistant Canvas Preprocessing for OCR
   ========================================================================== */
function preprocessTextROI(sourceCanvas, roi, options = {}) {
  const { scale = 2.3, pad = 14, forceInvert = false } = options;
  const sx = Math.floor(roi.x * sourceCanvas.width);
  const sy = Math.floor(roi.y * sourceCanvas.height);
  const sw = Math.max(12, Math.floor(roi.w * sourceCanvas.width));
  const sh = Math.max(12, Math.floor(roi.h * sourceCanvas.height));

  const outW = Math.round(sw * scale);
  const outH = Math.round(sh * scale);

  const canvas = document.createElement('canvas');
  canvas.width = outW + pad * 2;
  canvas.height = outH + pad * 2;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });

  // Quiet white margin dramatically boosts Tesseract single-line accuracy
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(sourceCanvas, sx, sy, sw, sh, pad, pad, outW, outH);

  const imgData = ctx.getImageData(pad, pad, outW, outH);
  const data = imgData.data;
  const count = outW * outH;
  const lum = new Uint8Array(count);
  const hist = new Uint32Array(256);

  let sum = 0;
  for (let i = 0; i < count; i++) {
    const p = i * 4;
    const g = Math.round(0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2]);
    lum[i] = g;
    hist[g]++;
    sum += g;
  }

  const mean = sum / count;
  // Auto-invert dark card headers (Xyz, Link, Dark Spells, silver/gold foil letters on dark base)
  const shouldInvert = forceInvert || mean < 118;

  // Percentile-based adaptive contrast stretching (5%..95%)
  let low = 0;
  let high = 255;
  let acc = 0;
  const lowTarget = count * 0.05;
  const highTarget = count * 0.95;

  for (let v = 0; v < 256; v++) {
    acc += hist[v];
    if (acc >= lowTarget) {
      low = v;
      break;
    }
  }
  acc = 0;
  for (let v = 0; v < 256; v++) {
    acc += hist[v];
    if (acc >= highTarget) {
      high = v;
      break;
    }
  }
  const span = Math.max(24, high - low);

  for (let i = 0; i < count; i++) {
    let v = ((lum[i] - low) * 255) / span;
    if (v < 0) v = 0;
    else if (v > 255) v = 255;

    if (shouldInvert) v = 255 - v;

    // Soft S-curve contrast boost: cleans foil noise without erasing thin strokes
    const norm = v / 255;
    const boosted = norm < 0.5
      ? 2 * norm * norm
      : 1 - 2 * (1 - norm) * (1 - norm);
    const out = Math.round(boosted * 255);

    const p = i * 4;
    data[p] = out;
    data[p + 1] = out;
    data[p + 2] = out;
    data[p + 3] = 255;
  }

  ctx.putImageData(imgData, pad, pad);
  return canvas;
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

function extractSetCodeCandidates(rawText) {
  if (!rawText) return [];
  const cleaned = rawText
    .toUpperCase()
    .replace(/[–—~_.]/g, '-')
    .replace(/\s*-\s*/g, '-');

  const results = new Set();
  const regex = /([A-Z0-9]{2,6})-([A-Z]{0,3})([0-9OILSBZGDQ]{2,4})/g;
  let match;
  while ((match = regex.exec(cleaned)) !== null) {
    const [, prefix, region, rawNum] = match;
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
  const repaired = repairNumericDigits(rawText).replace(/[^0-9\s]/g, ' ');
  const matches = repaired.match(/\b\d{7,8}\b/g) || [];
  // Also try joining separated digits if OCR inserted a space in an 8-digit code
  const compact = repaired.replace(/\s+/g, '');
  if (/^\d{7,8}$/.test(compact) && !matches.includes(compact)) {
    matches.push(compact);
  }
  return Array.from(new Set(matches));
}

function cleanCardTitleOCR(rawText) {
  return String(rawText || '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/[^a-zA-ZÀ-ÿ0-9\s'\-:]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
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

function scoreTitleSimilarity(query, cardName) {
  const q = normalizeForMatch(query);
  const c = normalizeForMatch(cardName);
  if (!q || !c) return 0;
  if (q === c) return 1;
  if (c.includes(q) && q.length >= 4) return 0.88;

  const qTokens = q.split(' ').filter((t) => t.length >= 2);
  const cTokens = c.split(' ').filter((t) => t.length >= 2);
  if (qTokens.length === 0 || cTokens.length === 0) return 0;

  let matched = 0;
  for (const qt of qTokens) {
    if (cTokens.some((ct) => ct === qt || ct.startsWith(qt) || (qt.length >= 4 && ct.includes(qt)))) {
      matched++;
    }
  }
  return matched / Math.max(qTokens.length, cTokens.length * 0.85);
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

  // Case 2: Uploaded / captured static photo
  if (state.photoImage && state.photoImage.naturalWidth > 0) {
    const img = state.photoImage;
    const iw = img.naturalWidth;
    const ih = img.naturalHeight;
    const ratio = iw / ih;

    let sx = 0;
    let sy = 0;
    let sw = iw;
    let sh = ih;

    // If the photo is already roughly Yu-Gi-Oh! card proportions (59/86 ≈ 0.686), use full image!
    // Otherwise crop the centered 59:86 card area (e.g. from a wide mobile photo).
    if (ratio < 0.56 || ratio > 0.80) {
      const targetRatio = 59 / 86;
      if (ratio > targetRatio) {
        sh = ih * 0.88;
        sw = sh * targetRatio;
      } else {
        sw = iw * 0.88;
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
      // 2A. Set Code ROI (e.g. RA01-IT008, LOB-E001, LDD-I001)
      setScanningUIState(true, 'Lettura Codice Set...');
      const setCodeCanvas = preprocessTextROI(cardCanvas, ROI.SETCODE, { scale: 2.5 });
      await worker.setParameters({
        tessedit_char_whitelist: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789- ',
      });
      const setCodeRes = await worker.recognize(setCodeCanvas);
      trace.setCodeRaw = (setCodeRes?.data?.text || '').replace(/\s+/g, ' ').trim();
      const detectedCodes = extractSetCodeCandidates(trace.setCodeRaw);

      for (const code of detectedCodes) {
        // Check locked set cards first (zero network latency!)
        if (state.lockedSetCards.length > 0) {
          const localMatches = state.lockedSetCards.filter((c) => {
            const prints = getCardPrintsList(c);
            return prints.some((p) => matchSetCodes(p.set_code, code));
          });
          for (const card of localMatches) {
            collected.push({
              card,
              confidence: 97,
              priority: 5,
              method: `Codice ${code}`,
              matchedSetCode: code,
            });
            gotExactIdMatch = true;
          }
        }

        // Global API lookup for Set Code
        try {
          const apiMatches = await api.lookupByCodeOrPasscode(code);
          if (Array.isArray(apiMatches) && apiMatches.length > 0) {
            for (const card of apiMatches.slice(0, 4)) {
              collected.push({
                card,
                confidence: 96,
                priority: 5,
                method: `Codice ${code}`,
                matchedSetCode: code,
              });
              gotExactIdMatch = true;
            }
          }
        } catch (err) {
          console.warn('[Scanner] Set code lookup failed:', err);
        }
      }

      // 2B. 8-Digit Passcode ROI (bottom-left)
      if (!gotExactIdMatch) {
        setScanningUIState(true, 'Lettura Passcode 8 cifre...');
        const passcodeCanvas = preprocessTextROI(cardCanvas, ROI.PASSCODE, { scale: 2.6 });
        await worker.setParameters({
          tessedit_char_whitelist: '0123456789OILSBZG ',
        });
        const passRes = await worker.recognize(passcodeCanvas);
        trace.passcodeRaw = (passRes?.data?.text || '').replace(/\s+/g, ' ').trim();
        const passcodes = extractPasscodeCandidates(trace.passcodeRaw);

        for (const passcode of passcodes) {
          const numericId = Number(passcode);
          if (state.lockedSetCards.length > 0) {
            const localHit = state.lockedSetCards.find(
              (c) => String(c.id) === passcode || Number(c.id) === numericId
            );
            if (localHit) {
              collected.push({
                card: localHit,
                confidence: 98,
                priority: 5,
                method: `Passcode ${passcode}`,
                matchedSetCode: localHit.setEntry?.set_code || null,
              });
              gotExactIdMatch = true;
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
                gotExactIdMatch = true;
              }
            }
          } catch (err) {
            console.warn('[Scanner] Passcode lookup failed:', err);
          }
        }
      }

      // 2C. Card Title ROI (top banner — runs when Code & Passcode didn't find an exact match)
      if (!gotExactIdMatch) {
        setScanningUIState(true, 'Lettura Titolo Carta...');
        const titleCanvas = preprocessTextROI(cardCanvas, ROI.TITLE, { scale: 2.2 });
        await worker.setParameters({
          tessedit_char_whitelist: '',
        });
        const titleRes = await worker.recognize(titleCanvas);
        trace.titleRaw = cleanCardTitleOCR(titleRes?.data?.text || '');

        if (trace.titleRaw.length >= 3) {
          // Local fuzzy match in locked expansion
          if (state.lockedSetCards.length > 0) {
            const fuzzyLocal = state.lockedSetCards
              .map((card) => ({
                card,
                score: Math.max(
                  scoreTitleSimilarity(trace.titleRaw, card.name),
                  scoreTitleSimilarity(trace.titleRaw, card.name_en || '')
                ),
              }))
              .filter((x) => x.score >= 0.42)
              .sort((a, b) => b.score - a.score)
              .slice(0, 4);

            for (const item of fuzzyLocal) {
              collected.push({
                card: item.card,
                confidence: Math.round(Math.min(92, item.score * 90)),
                priority: 3,
                method: 'Titolo OCR',
                matchedSetCode: item.card.setEntry?.set_code || null,
              });
            }
          }

          // Global API search by OCR title
          try {
            const searchRes = await api.searchCards({ q: trace.titleRaw, limit: 8 });
            const hits = Array.isArray(searchRes?.data) ? searchRes.data : [];
            for (const card of hits.slice(0, 5)) {
              const sim = Math.max(
                scoreTitleSimilarity(trace.titleRaw, card.name),
                scoreTitleSimilarity(trace.titleRaw, card.name_en || '')
              );
              collected.push({
                card,
                confidence: Math.max(58, Math.round(Math.min(91, sim * 92))),
                priority: 3,
                method: 'Titolo OCR',
                matchedSetCode: null,
              });
            }
          } catch (err) {
            console.warn('[Scanner] Title search failed:', err);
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

  // Check flashlight / torch capability (iPhone / Android back camera)
  try {
    const caps = state.videoTrack?.getCapabilities?.();
    state.torchSupported = Boolean(caps && caps.torch);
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
      hintEl.textContent = 'Allinea la carta nel mirino 59:86 e premi Scansiona';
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
  const filtered = q
    ? state.allSets.filter((s) =>
        String(s.set_name || '').toLowerCase().includes(q) ||
        String(s.set_code || '').toLowerCase().includes(q)
      )
    : state.allSets;

  const optionsHtml = [
    `<option value="">🌐 Riconoscimento Globale (Tutte le carte)</option>`,
    ...filtered.slice(0, 300).map((s) => {
      const code = s.set_code ? `[${escapeHtml(s.set_code)}] ` : '';
      const count = s.num_of_cards ? ` (${s.num_of_cards})` : '';
      const selected = s.set_name === state.lockedSetName ? ' selected' : '';
      return `<option value="${escapeHtml(s.set_name)}"${selected}>${code}${escapeHtml(s.set_name)}${count}</option>`;
    }),
  ];

  selectEl.innerHTML = optionsHtml.join('');
}

function renderResultsDrawer() {
  const host = state.container?.querySelector('#scanner-results-host');
  if (!host) return;

  if (state.candidates.length === 0) {
    host.innerHTML = `
      <div class="empty-state" style="padding: 26px 16px;">
        <div style="font-size:1.7rem;">🃏</div>
        <h3>Pronto a riconoscere la tua carta</h3>
        <p>Inquadra una carta nel mirino 59:86 e premi <strong>Scansiona Carta</strong>, oppure carica una foto. Blocca un'espansione sopra per il riconoscimento visivo istantaneo anche sulle Foil!</p>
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
  const priceEur = getCardPriceEur(card, activePrint);
  const imgUrl = getCardImageUrl(card.id, 'small', true);
  const fallbackImgUrl = getDirectCardImageUrl(card.id, 'small');
  const confClass = active.confidence >= 80 ? '' : 'medium';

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
              <button type="button" class="btn btn-sm btn-outline" id="btn-toggle-torch" hidden>🔦 Flash</button>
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
