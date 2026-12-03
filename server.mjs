#!/usr/bin/env node
/**
 * Alfredo's Collection — Yu-Gi-Oh! Vault Backend Server
 * Pure Node.js 22 (zero external npm dependencies).
 *
 * Features:
 * - Static PWA hosting from public/ with SPA fallback & proper MIME types
 * - Disk-cached YGOPRODeck API proxy (sets, archetypes, bilingual IT+EN set cards, ultra-detailed search)
 * - CORS-enabled card image proxy & disk cache (/api/img/:size/:id) for canvas/scanner pixel reading
 * - Atomic JSON collection storage & sync (/api/collection, /api/collection/upsert)
 */

import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 4321;
const HOST = process.env.HOST || '0.0.0.0';

const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = path.join(__dirname, 'data');
const CACHE_DIR = path.join(DATA_DIR, 'cache');
const SETS_CACHE_DIR = path.join(CACHE_DIR, 'sets');
const SEARCH_CACHE_DIR = path.join(CACHE_DIR, 'search');
const IMG_CACHE_DIR = path.join(CACHE_DIR, 'img');
const COLLECTION_FILE = path.join(DATA_DIR, 'collection.json');

const YGOPRO_API_BASE = 'https://db.ygoprodeck.com/api/v7';
const YGOPRO_IMG_BASE = 'https://images.ygoprodeck.com/images';
const USER_AGENT = "AlfredosCollectionYGO/1.0 (+local-pwa-proxy)";

const TTL_SETS_MS = 24 * 60 * 60 * 1000;       // 24h
const TTL_ARCHETYPES_MS = 24 * 60 * 60 * 1000; // 24h
const TTL_SET_CARDS_MS = 72 * 60 * 60 * 1000;  // 72h
const TTL_SEARCH_MS = 6 * 60 * 60 * 1000;      // 6h

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

const LEGACY_IT_PREFIX_MAP = {
  LDD: 'LOB', // La Leggenda del Drago Bianco Occhi Blu (IT) -> LOB
  PMT: 'MRD', // Predoni Metallici (IT) -> MRD
  SDM: 'MRL', // Sovrano della Magia (IT) -> MRL / SRL
  SDF: 'PSV', // Servitore del Faraone (IT) -> PSV
  LDI: 'LON', // Labirinto dell'Incubo (IT) -> LON
  EOT: 'LOD', // Eredita dell'Oscurita (IT) -> LOD
  PGD: 'PGD',
  MFC: 'MFC',
  DCR: 'DCR',
  IOC: 'IOC',
  AST: 'AST',
};

const PREFIX_EQUIVALENTS = {
  MRL: ['MRL', 'SRL', 'SDM'],
  SRL: ['SRL', 'MRL', 'SDM'],
  SDM: ['SDM', 'MRL', 'SRL'],
  LOB: ['LOB', 'LDD'],
  LDD: ['LDD', 'LOB'],
  MRD: ['MRD', 'PMT'],
  PMT: ['PMT', 'MRD'],
  PSV: ['PSV', 'SDF'],
  SDF: ['SDF', 'PSV'],
  LON: ['LON', 'LDI'],
  LDI: ['LDI', 'LON'],
  LOD: ['LOD', 'EOT'],
  EOT: ['EOT', 'LOD'],
};

const CATEGORY_TO_YGOPRO_TYPES = {
  'Spell Card': 'Spell Card',
  'Trap Card': 'Trap Card',
  'Normal Monster': 'Normal Monster,Normal Tuner Monster,Pendulum Normal Monster',
  'Link': 'Link Monster',
  'Fusion': 'Fusion Monster,Pendulum Effect Fusion Monster',
  'Synchro': 'Synchro Monster,Synchro Tuner Monster,Synchro Pendulum Effect Monster',
  'XYZ': 'XYZ Monster,XYZ Pendulum Effect Monster',
  'Ritual': 'Ritual Monster,Ritual Effect Monster,Pendulum Effect Ritual Monster',
  'Pendulum': 'Pendulum Normal Monster,Pendulum Effect Monster,Pendulum Tuner Effect Monster,Pendulum Flip Effect Monster,Pendulum Effect Fusion Monster,Synchro Pendulum Effect Monster,XYZ Pendulum Effect Monster,Pendulum Effect Ritual Monster',
};

// In-memory inflight request deduplication & fast cache
const inflightRequests = new Map();
let collectionWriteChain = Promise.resolve();

// --- Filesystem & Atomic Helpers ---

async function ensureDir(dirPath) {
  await fs.mkdir(dirPath, { recursive: true });
}

async function writeFileAtomic(targetPath, data) {
  await ensureDir(path.dirname(targetPath));
  const tmpPath = `${targetPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  await fs.writeFile(tmpPath, data);
  await fs.rename(tmpPath, targetPath);
}

async function readJsonCache(filePath, ttlMs, forceRefresh = false) {
  if (forceRefresh) return null;
  try {
    const stat = await fs.stat(filePath);
    if (Date.now() - stat.mtimeMs > ttlMs) return null;
    const raw = await fs.readFile(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function readStaleJsonCache(filePath) {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function writeJsonCache(filePath, obj) {
  try {
    await writeFileAtomic(filePath, JSON.stringify(obj));
  } catch (err) {
    console.warn(`[cache] Failed writing ${filePath}:`, err.message);
  }
}

function safeSlug(input) {
  const base = String(input || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  const hash = crypto.createHash('sha1').update(String(input || '')).digest('hex').slice(0, 10);
  return `${base || 'item'}-${hash}`;
}

function dedupe(key, fn) {
  if (inflightRequests.has(key)) return inflightRequests.get(key);
  const promise = Promise.resolve()
    .then(fn)
    .finally(() => inflightRequests.delete(key));
  inflightRequests.set(key, promise);
  return promise;
}

// --- Set Code Normalization (mirrors public/js/contracts.js) ---

function normalizeSetCode(rawInput) {
  if (!rawInput || typeof rawInput !== 'string') return null;
  const cleaned = rawInput.trim().toUpperCase().replace(/\s+/g, '');
  const match = cleaned.match(/^([A-Z0-9]{2,6})-([A-Z]{0,3})(\d{1,4}[A-Z]?)$/);
  if (!match) {
    if (/^[A-Z0-9]{3,6}$/.test(cleaned)) {
      const mappedPrefix = LEGACY_IT_PREFIX_MAP[cleaned] || cleaned;
      return {
        raw: cleaned,
        prefix: cleaned,
        mappedPrefix,
        region: '',
        number: '',
        canonical: mappedPrefix,
        rawCanonical: cleaned,
        isPrefixOnly: true,
      };
    }
    return null;
  }
  const [, prefix, region, rawNum] = match;
  const paddedNum = /^\d+$/.test(rawNum) ? rawNum.padStart(3, '0') : rawNum;
  const mappedPrefix = LEGACY_IT_PREFIX_MAP[prefix] || prefix;
  return {
    raw: cleaned,
    prefix,
    mappedPrefix,
    region,
    number: paddedNum,
    canonical: `${mappedPrefix}-${paddedNum}`,
    rawCanonical: `${prefix}-${paddedNum}`,
    isPrefixOnly: false,
  };
}

function matchSetCodes(codeA, codeB) {
  const normA = normalizeSetCode(codeA);
  const normB = normalizeSetCode(codeB);
  if (!normA || !normB) return false;
  if (normA.isPrefixOnly) {
    const equivA = PREFIX_EQUIVALENTS[normA.mappedPrefix] || [normA.prefix, normA.mappedPrefix];
    return equivA.includes(normB.prefix) || equivA.includes(normB.mappedPrefix);
  }
  if (normB.isPrefixOnly) {
    const equivB = PREFIX_EQUIVALENTS[normB.mappedPrefix] || [normB.prefix, normB.mappedPrefix];
    return equivB.includes(normA.prefix) || equivB.includes(normA.mappedPrefix);
  }
  if (normA.canonical === normB.canonical || normA.rawCanonical === normB.rawCanonical) {
    return true;
  }
  if (normA.number && normA.number === normB.number) {
    const equivA = PREFIX_EQUIVALENTS[normA.mappedPrefix] || [normA.prefix, normA.mappedPrefix];
    return equivA.includes(normB.prefix) || equivA.includes(normB.mappedPrefix);
  }
  return false;
}

// --- Upstream YGOPRODeck Helpers ---

async function fetchUpstreamJson(url, { timeoutMs = 22000, allow400Empty = false } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': USER_AGENT,
        Accept: 'application/json',
      },
      signal: controller.signal,
    });
    if (allow400Empty && (res.status === 400 || res.status === 404)) {
      return { data: [] };
    }
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`Upstream HTTP ${res.status}: ${txt.slice(0, 180)}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

function mergeBilingualCards(enCards = [], itCards = []) {
  const byId = new Map();

  for (const en of enCards) {
    if (!en || en.id == null) continue;
    byId.set(Number(en.id), {
      ...en,
      name: en.name,
      name_en: en.name,
      desc: en.desc || '',
      desc_en: en.desc || '',
    });
  }

  for (const it of itCards) {
    if (!it || it.id == null) continue;
    const id = Number(it.id);
    const existing = byId.get(id);
    if (existing) {
      byId.set(id, {
        ...existing,
        name: it.name || existing.name,
        name_en: existing.name_en || existing.name,
        desc: it.desc || existing.desc,
        desc_en: existing.desc_en || existing.desc,
        // Keep EN card_sets (always full TCG set codes/rarities), fallback to IT if EN lacked them
        card_sets: (existing.card_sets && existing.card_sets.length > 0) ? existing.card_sets : (it.card_sets || []),
        card_prices: (existing.card_prices && existing.card_prices.length > 0) ? existing.card_prices : (it.card_prices || []),
        card_images: (existing.card_images && existing.card_images.length > 0) ? existing.card_images : (it.card_images || []),
        banlist_info: existing.banlist_info || it.banlist_info,
      });
    } else {
      byId.set(id, {
        ...it,
        name: it.name,
        name_en: it.name_en || it.name,
        desc: it.desc || '',
        desc_en: it.desc || '',
      });
    }
  }

  return Array.from(byId.values());
}

async function fetchCardsByIdsBilingual(ids) {
  const uniqueIds = Array.from(new Set(ids.map((x) => String(x).trim()).filter((x) => /^\d+$/.test(x))));
  if (uniqueIds.length === 0) return [];

  const allEn = [];
  const allIt = [];
  const batchSize = 80;

  for (let i = 0; i < uniqueIds.length; i += batchSize) {
    const batch = uniqueIds.slice(i, i + batchSize).join(',');
    const [enRes, itRes] = await Promise.all([
      fetchUpstreamJson(`${YGOPRO_API_BASE}/cardinfo.php?id=${encodeURIComponent(batch)}`, { allow400Empty: true }).catch(() => ({ data: [] })),
      fetchUpstreamJson(`${YGOPRO_API_BASE}/cardinfo.php?id=${encodeURIComponent(batch)}&language=it`, { allow400Empty: true }).catch(() => ({ data: [] })),
    ]);
    if (Array.isArray(enRes?.data)) allEn.push(...enRes.data);
    if (Array.isArray(itRes?.data)) allIt.push(...itRes.data);
  }

  return mergeBilingualCards(allEn, allIt);
}

// --- Cached Domain Data Functions ---

async function getCardSetsData(forceRefresh = false) {
  const cachePath = path.join(CACHE_DIR, 'cardsets.json');
  const cached = await readJsonCache(cachePath, TTL_SETS_MS, forceRefresh);
  if (cached) return cached;

  return dedupe(`sets:${forceRefresh}`, async () => {
    try {
      const raw = await fetchUpstreamJson(`${YGOPRO_API_BASE}/cardsets.php`);
      const list = Array.isArray(raw) ? raw : [];
      list.sort((a, b) => {
        const da = a?.tcg_date ? String(a.tcg_date) : '';
        const db = b?.tcg_date ? String(b.tcg_date) : '';
        if (da && db && da !== db) return db.localeCompare(da);
        if (da && !db) return -1;
        if (!da && db) return 1;
        return String(a?.set_name || '').localeCompare(String(b?.set_name || ''));
      });
      await writeJsonCache(cachePath, list);
      return list;
    } catch (err) {
      const stale = await readStaleJsonCache(cachePath);
      if (stale) return stale;
      throw err;
    }
  });
}

async function getArchetypesData(forceRefresh = false) {
  const cachePath = path.join(CACHE_DIR, 'archetypes.json');
  const cached = await readJsonCache(cachePath, TTL_ARCHETYPES_MS, forceRefresh);
  if (cached) return cached;

  return dedupe(`archetypes:${forceRefresh}`, async () => {
    try {
      const raw = await fetchUpstreamJson(`${YGOPRO_API_BASE}/archetypes.php`);
      const list = Array.isArray(raw)
        ? raw
            .map((item) => (typeof item === 'string' ? item : item?.archetype_name))
            .filter(Boolean)
            .sort((a, b) => a.localeCompare(b))
        : [];
      await writeJsonCache(cachePath, list);
      return list;
    } catch (err) {
      const stale = await readStaleJsonCache(cachePath);
      if (stale) return stale;
      throw err;
    }
  });
}

async function getSetCardsData(setName, forceRefresh = false) {
  const cleanName = String(setName || '').trim();
  if (!cleanName) return [];

  const cachePath = path.join(SETS_CACHE_DIR, `${safeSlug(cleanName)}.json`);
  const cached = await readJsonCache(cachePath, TTL_SET_CARDS_MS, forceRefresh);
  if (cached) return cached;

  return dedupe(`set-cards:${cleanName.toLowerCase()}:${forceRefresh}`, async () => {
    try {
      const encoded = encodeURIComponent(cleanName);
      const [itRes, enRes] = await Promise.all([
        fetchUpstreamJson(`${YGOPRO_API_BASE}/cardinfo.php?cardset=${encoded}&language=it`, { allow400Empty: true }).catch(() => ({ data: [] })),
        fetchUpstreamJson(`${YGOPRO_API_BASE}/cardinfo.php?cardset=${encoded}`, { allow400Empty: true }).catch(() => ({ data: [] })),
      ]);

      const enCards = Array.isArray(enRes?.data) ? enRes.data : [];
      const itCards = Array.isArray(itRes?.data) ? itRes.data : [];
      const merged = mergeBilingualCards(enCards, itCards);

      if (merged.length > 0) {
        await writeJsonCache(cachePath, merged);
      }
      return merged;
    } catch (err) {
      const stale = await readStaleJsonCache(cachePath);
      if (stale) return stale;
      throw err;
    }
  });
}

// --- Post-Filtering & Sorting for Search ---

function getCardPriceEurServer(card, setEntry = null) {
  if (setEntry && setEntry.set_price && Number(setEntry.set_price) > 0) {
    const cm = Number(card?.card_prices?.[0]?.cardmarket_price || 0);
    if (cm > 0) return cm;
    return Number(setEntry.set_price) || 0;
  }
  const cm = Number(card?.card_prices?.[0]?.cardmarket_price || 0);
  if (cm > 0) return cm;
  const tcg = Number(card?.card_prices?.[0]?.tcgplayer_price || 0);
  return tcg > 0 ? Number((tcg * 0.92).toFixed(2)) : 0;
}

function matchesCategory(card, category) {
  if (!category) return true;
  const type = String(card.type || '').toLowerCase();
  const frame = String(card.frameType || '').toLowerCase();
  const cat = String(category).toLowerCase();

  if (cat === 'monster') return type.includes('monster');
  if (cat === 'spell card' || cat === 'spell') return type.includes('spell');
  if (cat === 'trap card' || cat === 'trap') return type.includes('trap');
  if (cat === 'normal monster') return type.includes('normal') && type.includes('monster') && !type.includes('effect');
  if (cat === 'effect monster') return type.includes('effect') && type.includes('monster');
  if (cat === 'ritual') return type.includes('ritual') && type.includes('monster');
  if (cat === 'fusion') return type.includes('fusion') || frame === 'fusion';
  if (cat === 'synchro') return type.includes('synchro') || frame === 'synchro';
  if (cat === 'xyz') return type.includes('xyz') || frame === 'xyz';
  if (cat === 'pendulum') return type.includes('pendulum') || frame.includes('pendulum');
  if (cat === 'link') return type.includes('link') || frame === 'link';
  return type.includes(cat);
}

function parseOptionalNumber(val) {
  if (val === undefined || val === null || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function applyCardFilters(cards, params) {
  const {
    q = '',
    category = '',
    attribute = '',
    race = '',
    levelMin = null,
    levelMax = null,
    link = null,
    scale = null,
    atkMin = null,
    atkMax = null,
    defMin = null,
    defMax = null,
    archetype = '',
    rarity = '',
    banlist = '',
    priceMin = null,
    priceMax = null,
    setCode = '',
    textMatchMode = false,
  } = params;

  const qLower = String(q || '').trim().toLowerCase();
  const attrUpper = String(attribute || '').trim().toUpperCase();
  const raceLower = String(race || '').trim().toLowerCase();
  const archLower = String(archetype || '').trim().toLowerCase();
  const rarityLower = String(rarity || '').trim().toLowerCase();
  const banLower = String(banlist || '').trim().toLowerCase();

  return cards.filter((card) => {
    if (!matchesCategory(card, category)) return false;

    if (attrUpper && String(card.attribute || '').toUpperCase() !== attrUpper) return false;
    if (raceLower && String(card.race || '').toLowerCase() !== raceLower) return false;
    if (archLower && String(card.archetype || '').toLowerCase() !== archLower) return false;

    const cardLvl = card.level !== undefined ? Number(card.level) : (card.linkval !== undefined ? Number(card.linkval) : null);
    if (levelMin !== null && (cardLvl === null || cardLvl < levelMin)) return false;
    if (levelMax !== null && (cardLvl === null || cardLvl > levelMax)) return false;
    if (link !== null && Number(card.linkval) !== link) return false;
    if (scale !== null && Number(card.scale) !== scale) return false;

    if (atkMin !== null && (card.atk === undefined || card.atk === null || Number(card.atk) < atkMin)) return false;
    if (atkMax !== null && (card.atk === undefined || card.atk === null || Number(card.atk) > atkMax)) return false;
    if (defMin !== null && (card.def === undefined || card.def === null || Number(card.def) < defMin)) return false;
    if (defMax !== null && (card.def === undefined || card.def === null || Number(card.def) > defMax)) return false;

    if (rarityLower) {
      const sets = Array.isArray(card.card_sets) ? card.card_sets : [];
      const hasRarity = sets.some((s) => String(s.set_rarity || '').toLowerCase().includes(rarityLower));
      if (!hasRarity) return false;
    }

    if (setCode) {
      const sets = Array.isArray(card.card_sets) ? card.card_sets : [];
      const hasCode = sets.some((s) => matchSetCodes(s.set_code, setCode));
      if (!hasCode) return false;
    }

    if (banLower) {
      const bl = card.banlist_info || {};
      const banTcg = String(bl.ban_tcg || '').toLowerCase();
      const banOcg = String(bl.ban_ocg || '').toLowerCase();
      const banGoat = String(bl.ban_goat || '').toLowerCase();
      if (banLower === 'tcg') {
        if (!banTcg) return false;
      } else if (banLower === 'ocg') {
        if (!banOcg) return false;
      } else if (banLower === 'goat') {
        if (!banGoat) return false;
      } else if (banLower === 'banned' || banLower === 'forbidden') {
        if (banTcg !== 'banned' && banTcg !== 'forbidden') return false;
      } else if (banLower === 'limited') {
        if (banTcg !== 'limited') return false;
      } else if (banLower === 'semi-limited') {
        if (banTcg !== 'semi-limited') return false;
      } else if (banLower === 'unlimited') {
        if (banTcg) return false;
      } else {
        if (banTcg !== banLower && banOcg !== banLower) return false;
      }
    }

    if (priceMin !== null || priceMax !== null) {
      const price = getCardPriceEurServer(card);
      if (priceMin !== null && price < priceMin) return false;
      if (priceMax !== null && price > priceMax) return false;
    }

    if (textMatchMode && qLower) {
      const inName = String(card.name || '').toLowerCase().includes(qLower);
      const inNameEn = String(card.name_en || '').toLowerCase().includes(qLower);
      const inDesc = String(card.desc || '').toLowerCase().includes(qLower);
      const inDescEn = String(card.desc_en || '').toLowerCase().includes(qLower);
      const inId = String(card.id || '').includes(qLower);
      const inSetCode = Array.isArray(card.card_sets) && card.card_sets.some((s) =>
        String(s.set_code || '').toLowerCase().includes(qLower) || matchSetCodes(s.set_code, qLower)
      );
      if (!inName && !inNameEn && !inDesc && !inDescEn && !inId && !inSetCode) return false;
    }

    return true;
  });
}

function sortCards(cards, sort = 'relevance', q = '') {
  const qLower = String(q || '').trim().toLowerCase();
  const list = [...cards];

  switch (sort) {
    case 'name_asc':
      return list.sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'it'));
    case 'name_desc':
      return list.sort((a, b) => String(b.name || '').localeCompare(String(a.name || ''), 'it'));
    case 'price_desc':
      return list.sort((a, b) => getCardPriceEurServer(b) - getCardPriceEurServer(a));
    case 'price_asc':
      return list.sort((a, b) => getCardPriceEurServer(a) - getCardPriceEurServer(b));
    case 'atk_desc':
      return list.sort((a, b) => (Number(b.atk ?? -1)) - (Number(a.atk ?? -1)));
    case 'atk_asc':
      return list.sort((a, b) => (Number(a.atk ?? 999999)) - (Number(b.atk ?? 999999)));
    case 'def_desc':
      return list.sort((a, b) => (Number(b.def ?? -1)) - (Number(a.def ?? -1)));
    case 'level_desc':
      return list.sort((a, b) => (Number(b.level ?? b.linkval ?? -1)) - (Number(a.level ?? a.linkval ?? -1)));
    case 'level_asc':
      return list.sort((a, b) => (Number(a.level ?? a.linkval ?? 99)) - (Number(b.level ?? b.linkval ?? 99)));
    case 'newest':
      return list.sort((a, b) => Number(b.id || 0) - Number(a.id || 0));
    case 'relevance':
    default: {
      if (!qLower) return list;
      const score = (c) => {
        const n = String(c.name || '').toLowerCase();
        const ne = String(c.name_en || '').toLowerCase();
        if (n === qLower || ne === qLower) return 100;
        if (n.startsWith(qLower) || ne.startsWith(qLower)) return 80;
        if (n.includes(qLower) || ne.includes(qLower)) return 60;
        return 20;
      };
      return list.sort((a, b) => score(b) - score(a) || String(a.name || '').localeCompare(String(b.name || ''), 'it'));
    }
  }
}

async function searchBySetCode(rawCode) {
  const norm = normalizeSetCode(rawCode);
  if (!norm) return [];

  const sets = await getCardSetsData();
  const prefixCandidates = new Set(
    PREFIX_EQUIVALENTS[norm.mappedPrefix] || [norm.prefix, norm.mappedPrefix]
  );

  const matchingSets = sets.filter((s) => {
    const sc = String(s.set_code || '').toUpperCase();
    return prefixCandidates.has(sc);
  });

  if (matchingSets.length === 0) return [];

  // Load up to 3 matching sets (usually 1)
  const cardsArrays = await Promise.all(
    matchingSets.slice(0, 3).map((s) => getSetCardsData(s.set_name).catch(() => []))
  );

  const mergedById = new Map();
  for (const arr of cardsArrays) {
    for (const card of arr) {
      const cardSets = Array.isArray(card.card_sets) ? card.card_sets : [];
      const matchedPrint = cardSets.find((cs) => matchSetCodes(cs.set_code, rawCode));
      if (matchedPrint) {
        if (!mergedById.has(card.id)) {
          mergedById.set(card.id, {
            ...card,
            setEntry: matchedPrint,
          });
        }
      }
    }
  }

  return Array.from(mergedById.values());
}

async function handleSearchQuery(searchParams) {
  const q = (searchParams.get('q') || searchParams.get('fname') || '').trim();
  const idParam = (searchParams.get('id') || '').trim();
  const idsParam = (searchParams.get('ids') || '').trim();
  const setCodeParam = (searchParams.get('setCode') || '').trim();
  const setName = (searchParams.get('setName') || searchParams.get('cardset') || '').trim();
  const category = (searchParams.get('category') || searchParams.get('type') || '').trim();
  const attribute = (searchParams.get('attribute') || '').trim();
  const race = (searchParams.get('race') || '').trim();
  const archetype = (searchParams.get('archetype') || '').trim();
  const rarity = (searchParams.get('rarity') || '').trim();
  const banlist = (searchParams.get('banlist') || '').trim();
  const sort = (searchParams.get('sort') || 'relevance').trim();

  const levelExact = parseOptionalNumber(searchParams.get('level'));
  const levelMin = parseOptionalNumber(searchParams.get('levelMin')) ?? levelExact;
  const levelMax = parseOptionalNumber(searchParams.get('levelMax')) ?? levelExact;
  const link = parseOptionalNumber(searchParams.get('link'));
  const scale = parseOptionalNumber(searchParams.get('scale'));

  const atkExact = parseOptionalNumber(searchParams.get('atk'));
  const atkMin = parseOptionalNumber(searchParams.get('atkMin')) ?? atkExact;
  const atkMax = parseOptionalNumber(searchParams.get('atkMax')) ?? atkExact;

  const defExact = parseOptionalNumber(searchParams.get('def'));
  const defMin = parseOptionalNumber(searchParams.get('defMin')) ?? defExact;
  const defMax = parseOptionalNumber(searchParams.get('defMax')) ?? defExact;

  const priceMin = parseOptionalNumber(searchParams.get('priceMin'));
  const priceMax = parseOptionalNumber(searchParams.get('priceMax'));

  const limit = Math.min(Math.max(parseOptionalNumber(searchParams.get('limit')) ?? 60, 1), 500);
  const offset = Math.max(parseOptionalNumber(searchParams.get('offset')) ?? 0, 0);

  const filterBag = {
    q,
    category,
    attribute,
    race,
    levelMin,
    levelMax,
    link,
    scale,
    atkMin,
    atkMax,
    defMin,
    defMax,
    archetype,
    rarity,
    banlist,
    priceMin,
    priceMax,
    setCode: setCodeParam,
  };

  // 1. Batch lookup by explicit comma-separated IDs (e.g. owned cards)
  if (idsParam) {
    const idList = idsParam.split(',').map((s) => s.trim()).filter(Boolean);
    const cards = await fetchCardsByIdsBilingual(idList);
    const filtered = sortCards(applyCardFilters(cards, { ...filterBag, textMatchMode: Boolean(q) }), sort, q);
    return {
      data: filtered.slice(offset, offset + limit),
      total: filtered.length,
      limit,
      offset,
    };
  }

  // 2. Passcode lookup (explicit id= or 5-9 digit q)
  const cleanPasscode = idParam || (/^\d{5,9}$/.test(q) ? q : '');
  if (cleanPasscode) {
    const candidates = [cleanPasscode];
    const stripped = cleanPasscode.replace(/^0+/, '');
    if (stripped && stripped !== cleanPasscode) candidates.push(stripped);
    const cards = await fetchCardsByIdsBilingual(candidates);
    const filtered = sortCards(applyCardFilters(cards, filterBag), sort, q);
    return {
      data: filtered.slice(offset, offset + limit),
      total: filtered.length,
      limit,
      offset,
    };
  }

  // 3. Explicit Set Code or Set-Code-formatted q (e.g. RA01-IT008, LOB-001, LDD-I001)
  const normFromQ = !setCodeParam && q ? normalizeSetCode(q) : null;
  const detectedSetCode = setCodeParam || (normFromQ && !normFromQ.isPrefixOnly ? q : '');
  if (detectedSetCode) {
    const setCodeHits = await searchBySetCode(detectedSetCode);
    if (setCodeHits.length > 0 || setCodeParam) {
      const filtered = sortCards(
        applyCardFilters(setCodeHits, { ...filterBag, setCode: detectedSetCode }),
        sort,
        q
      );
      return {
        data: filtered.slice(offset, offset + limit),
        total: filtered.length,
        limit,
        offset,
      };
    }
  }

  // 4. Scoped to a specific setName -> instant from bilingual disk-cached set cards
  if (setName) {
    const setCards = await getSetCardsData(setName);
    const filtered = sortCards(
      applyCardFilters(setCards, { ...filterBag, textMatchMode: Boolean(q) }),
      sort,
      q
    );
    return {
      data: filtered.slice(offset, offset + limit),
      total: filtered.length,
      limit,
      offset,
    };
  }

  // 5. General YGOPRODeck search (cached by canonical query key)
  const cacheKeyObj = {
    q,
    category,
    attribute,
    race,
    levelMin,
    levelMax,
    link,
    scale,
    atkMin,
    atkMax,
    defMin,
    defMax,
    archetype,
    banlist,
  };
  const cacheHash = crypto.createHash('sha1').update(JSON.stringify(cacheKeyObj)).digest('hex');
  const cachePath = path.join(SEARCH_CACHE_DIR, `${cacheHash}.json`);

  let baseCards = await readJsonCache(cachePath, TTL_SEARCH_MS);

  if (!baseCards) {
    baseCards = await dedupe(`search:${cacheHash}`, async () => {
      const qs = new URLSearchParams();
      if (attribute) qs.set('attribute', attribute.toUpperCase());
      if (race) qs.set('race', race);
      if (archetype) qs.set('archetype', archetype);
      if (scale !== null) qs.set('scale', String(scale));
      if (link !== null) qs.set('link', String(link));

      if (levelMin !== null && levelMax !== null && levelMin === levelMax) {
        qs.set('level', String(levelMin));
      } else if (levelMin !== null) {
        qs.set('level', `gte${levelMin}`);
      } else if (levelMax !== null) {
        qs.set('level', `lte${levelMax}`);
      }

      if (atkMin !== null && atkMax !== null && atkMin === atkMax) {
        qs.set('atk', String(atkMin));
      } else if (atkMin !== null) {
        qs.set('atk', `gte${atkMin}`);
      } else if (atkMax !== null) {
        qs.set('atk', `lte${atkMax}`);
      }

      if (defMin !== null && defMax !== null && defMin === defMax) {
        qs.set('def', String(defMin));
      } else if (defMin !== null) {
        qs.set('def', `gte${defMin}`);
      } else if (defMax !== null) {
        qs.set('def', `lte${defMax}`);
      }

      const banLower = banlist.toLowerCase();
      if (banLower === 'tcg' || banLower === 'ocg' || banLower === 'goat') {
        qs.set('banlist', banLower);
      } else if (banLower === 'banned' || banLower === 'forbidden' || banLower === 'limited' || banLower === 'semi-limited') {
        qs.set('banlist', 'tcg');
      }

      if (category && CATEGORY_TO_YGOPRO_TYPES[category]) {
        qs.set('type', CATEGORY_TO_YGOPRO_TYPES[category]);
      }

      const hasNarrowingParams = Array.from(qs.keys()).length > 0;

      if (q) {
        // Bilingual fname query (Italian + English in parallel!)
        const qsIt = new URLSearchParams(qs);
        qsIt.set('fname', q);
        qsIt.set('language', 'it');

        const qsEn = new URLSearchParams(qs);
        qsEn.set('fname', q);

        const [itRes, enRes] = await Promise.all([
          fetchUpstreamJson(`${YGOPRO_API_BASE}/cardinfo.php?${qsIt.toString()}`, { allow400Empty: true }).catch(() => ({ data: [] })),
          fetchUpstreamJson(`${YGOPRO_API_BASE}/cardinfo.php?${qsEn.toString()}`, { allow400Empty: true }).catch(() => ({ data: [] })),
        ]);

        const itData = Array.isArray(itRes?.data) ? itRes.data : [];
        const enData = Array.isArray(enRes?.data) ? enRes.data : [];

        // Hydrate missing language counterpart for small/medium result sets (<= 40 cards)
        const enIds = new Set(enData.map((c) => Number(c.id)));
        const itIds = new Set(itData.map((c) => Number(c.id)));
        const missingEnIds = itData.map((c) => Number(c.id)).filter((id) => !enIds.has(id));
        const missingItIds = enData.map((c) => Number(c.id)).filter((id) => !itIds.has(id));

        const extraCalls = [];
        if (missingEnIds.length > 0 && missingEnIds.length <= 40) {
          extraCalls.push(
            fetchUpstreamJson(`${YGOPRO_API_BASE}/cardinfo.php?id=${missingEnIds.join(',')}`, { allow400Empty: true })
              .then((r) => ({ lang: 'en', data: Array.isArray(r?.data) ? r.data : [] }))
              .catch(() => ({ lang: 'en', data: [] }))
          );
        }
        if (missingItIds.length > 0 && missingItIds.length <= 40) {
          extraCalls.push(
            fetchUpstreamJson(`${YGOPRO_API_BASE}/cardinfo.php?id=${missingItIds.join(',')}&language=it`, { allow400Empty: true })
              .then((r) => ({ lang: 'it', data: Array.isArray(r?.data) ? r.data : [] }))
              .catch(() => ({ lang: 'it', data: [] }))
          );
        }

        if (extraCalls.length > 0) {
          const extras = await Promise.all(extraCalls);
          for (const ex of extras) {
            if (ex.lang === 'en') enData.push(...ex.data);
            if (ex.lang === 'it') itData.push(...ex.data);
          }
        }

        let merged = mergeBilingualCards(enData, itData);

        // If fname yielded 0 results AND other narrowing filters exist, fetch with those filters
        // so we can match card effect text (desc / desc_en) locally!
        if (merged.length === 0 && hasNarrowingParams) {
          const fallbackQsIt = new URLSearchParams(qs);
          fallbackQsIt.set('language', 'it');
          const [fbEn, fbIt] = await Promise.all([
            fetchUpstreamJson(`${YGOPRO_API_BASE}/cardinfo.php?${qs.toString()}`, { allow400Empty: true }).catch(() => ({ data: [] })),
            fetchUpstreamJson(`${YGOPRO_API_BASE}/cardinfo.php?${fallbackQsIt.toString()}`, { allow400Empty: true }).catch(() => ({ data: [] })),
          ]);
          merged = mergeBilingualCards(fbEn?.data || [], fbIt?.data || []);
        }

        // Also try set-prefix fallback if q looks like a set prefix (e.g. "RA01") and still 0 hits
        if (merged.length === 0 && normFromQ && normFromQ.isPrefixOnly) {
          merged = await searchBySetCode(q);
        }

        if (merged.length > 0) {
          await writeJsonCache(cachePath, merged);
        }
        return merged;
      }

      // No text query `q`
      if (!hasNarrowingParams) {
        // Default browsing slice (latest 150 cards) so we never download the 30MB entire DB on empty search
        const defQsEn = new URLSearchParams({ sort: 'new', num: '150', offset: '0' });
        const defQsIt = new URLSearchParams({ sort: 'new', num: '150', offset: '0', language: 'it' });
        const [enRes, itRes] = await Promise.all([
          fetchUpstreamJson(`${YGOPRO_API_BASE}/cardinfo.php?${defQsEn.toString()}`, { allow400Empty: true }).catch(() => ({ data: [] })),
          fetchUpstreamJson(`${YGOPRO_API_BASE}/cardinfo.php?${defQsIt.toString()}`, { allow400Empty: true }).catch(() => ({ data: [] })),
        ]);
        const merged = mergeBilingualCards(enRes?.data || [], itRes?.data || []);
        if (merged.length > 0) await writeJsonCache(cachePath, merged);
        return merged;
      }

      const qsIt = new URLSearchParams(qs);
      qsIt.set('language', 'it');
      const [enRes, itRes] = await Promise.all([
        fetchUpstreamJson(`${YGOPRO_API_BASE}/cardinfo.php?${qs.toString()}`, { allow400Empty: true }).catch(() => ({ data: [] })),
        fetchUpstreamJson(`${YGOPRO_API_BASE}/cardinfo.php?${qsIt.toString()}`, { allow400Empty: true }).catch(() => ({ data: [] })),
      ]);
      const merged = mergeBilingualCards(enRes?.data || [], itRes?.data || []);
      if (merged.length > 0) await writeJsonCache(cachePath, merged);
      return merged;
    });
  }

  // Apply post-filters (priceMin/Max, rarity, exact ranges, effect-text if needed)
  const filtered = sortCards(
    applyCardFilters(baseCards, { ...filterBag, textMatchMode: Boolean(q) && baseCards.length > 0 }),
    sort,
    q
  );

  // If textMatchMode filtered out everything because fname matched something slightly normalized, fall back without textMatchMode
  const finalList = filtered.length > 0
    ? filtered
    : (q ? sortCards(applyCardFilters(baseCards, { ...filterBag, textMatchMode: false }), sort, q) : filtered);

  return {
    data: finalList.slice(offset, offset + limit),
    total: finalList.length,
    limit,
    offset,
  };
}

// --- Collection Storage ---

async function readCollection() {
  try {
    const raw = await fs.readFile(COLLECTION_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      version: Number(parsed?.version) || 1,
      updatedAt: Number(parsed?.updatedAt) || 0,
      entries: parsed?.entries && typeof parsed.entries === 'object' && !Array.isArray(parsed.entries)
        ? parsed.entries
        : {},
    };
  } catch {
    return { version: 1, updatedAt: 0, entries: {} };
  }
}

function enqueueCollectionWrite(mutator) {
  collectionWriteChain = collectionWriteChain
    .catch(() => {})
    .then(mutator);
  return collectionWriteChain;
}

// --- Image Proxy with CORS + Disk Cache ---

async function getCardImageBuffer(size, id) {
  const folder = size === 'small' ? 'cards_small' : size === 'cropped' ? 'cards_cropped' : 'cards';
  const diskPath = path.join(IMG_CACHE_DIR, size, `${id}.jpg`);

  try {
    return await fs.readFile(diskPath);
  } catch {
    // Cache miss -> download once
  }

  return dedupe(`img:${size}:${id}`, async () => {
    const url = `${YGOPRO_IMG_BASE}/${folder}/${id}.jpg`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': USER_AGENT },
        signal: controller.signal,
      });
      if (!res.ok) {
        const err = new Error(`Image upstream HTTP ${res.status}`);
        err.statusCode = res.status === 404 ? 404 : 502;
        throw err;
      }
      const arrBuf = await res.arrayBuffer();
      const buf = Buffer.from(arrBuf);
      await writeFileAtomic(diskPath, buf).catch(() => {});
      return buf;
    } finally {
      clearTimeout(timer);
    }
  });
}

// --- HTTP Response Helpers ---

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

async function readJsonBody(req, maxBytes = 10 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error('Payload too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(Object.assign(new Error('Invalid JSON body'), { statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}

async function serveStaticFile(req, res, pathname) {
  let relPath = pathname === '/' ? '/index.html' : pathname;
  try {
    relPath = decodeURIComponent(relPath);
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bad Request');
    return;
  }

  // Prevent directory traversal
  const resolved = path.resolve(PUBLIC_DIR, `.${relPath}`);
  if (!resolved.startsWith(PUBLIC_DIR)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }

  let targetFile = resolved;
  let stat = await fs.stat(targetFile).catch(() => null);

  if (stat && stat.isDirectory()) {
    targetFile = path.join(targetFile, 'index.html');
    stat = await fs.stat(targetFile).catch(() => null);
  }

  // SPA fallback to public/index.html for non-API routes without existing file
  if (!stat) {
    const hasExt = path.extname(relPath) !== '';
    if (!hasExt) {
      const indexFile = path.join(PUBLIC_DIR, 'index.html');
      const indexStat = await fs.stat(indexFile).catch(() => null);
      if (indexStat) {
        targetFile = indexFile;
        stat = indexStat;
      }
    }
  }

  if (!stat || !stat.isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    return;
  }

  const ext = path.extname(targetFile).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  const cacheControl = ext === '.html' || targetFile.endsWith('sw.js')
    ? 'no-cache'
    : (ext === '.png' || ext === '.svg' || ext === '.ico')
      ? 'public, max-age=86400'
      : 'no-cache';

  const buf = await fs.readFile(targetFile);
  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': buf.length,
    'Cache-Control': cacheControl,
  });
  if (req.method === 'HEAD') {
    res.end();
  } else {
    res.end(buf);
  }
}

// --- Main HTTP Router ---

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const { pathname, searchParams } = url;

    // Handle CORS preflight cleanly
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
      });
      res.end();
      return;
    }

    // --- Health ---
    if (pathname === '/api/health' && req.method === 'GET') {
      const col = await readCollection();
      sendJson(res, 200, {
        ok: true,
        timestamp: Date.now(),
        entriesCount: Object.keys(col.entries || {}).length,
      });
      return;
    }

    // --- YGOPRODeck Proxy: Sets ---
    if (pathname === '/api/ygopro/sets' && req.method === 'GET') {
      const forceRefresh = searchParams.get('refresh') === '1' || searchParams.get('forceRefresh') === '1';
      const sets = await getCardSetsData(forceRefresh);
      sendJson(res, 200, sets, { 'Cache-Control': 'public, max-age=3600' });
      return;
    }

    // --- YGOPRODeck Proxy: Archetypes ---
    if (pathname === '/api/ygopro/archetypes' && req.method === 'GET') {
      const forceRefresh = searchParams.get('refresh') === '1';
      const archetypes = await getArchetypesData(forceRefresh);
      sendJson(res, 200, archetypes, { 'Cache-Control': 'public, max-age=3600' });
      return;
    }

    // --- YGOPRODeck Proxy: Set Cards (Bilingual IT + EN) ---
    if (pathname === '/api/ygopro/set-cards' && req.method === 'GET') {
      const setName = (searchParams.get('name') || searchParams.get('cardset') || '').trim();
      if (!setName) {
        sendJson(res, 400, { error: 'Missing required query parameter: name' });
        return;
      }
      const forceRefresh = searchParams.get('refresh') === '1';
      const cards = await getSetCardsData(setName, forceRefresh);
      sendJson(res, 200, { set_name: setName, total: cards.length, data: cards }, {
        'Cache-Control': 'public, max-age=1800',
      });
      return;
    }

    // --- YGOPRODeck Proxy: Ultra-Detailed Search ---
    if (pathname === '/api/ygopro/search' && req.method === 'GET') {
      const result = await handleSearchQuery(searchParams);
      sendJson(res, 200, result, { 'Cache-Control': 'public, max-age=300' });
      return;
    }

    // --- Image Proxy with CORS for Canvas/Scanner ---
    const imgMatch = pathname.match(/^\/api\/img\/(small|cropped|full)\/(\d{1,12})(?:\.jpg)?$/);
    if (imgMatch && (req.method === 'GET' || req.method === 'HEAD')) {
      const [, size, cardId] = imgMatch;
      try {
        const buf = await getCardImageBuffer(size, cardId);
        res.writeHead(200, {
          'Content-Type': 'image/jpeg',
          'Content-Length': buf.length,
          'Access-Control-Allow-Origin': '*',
          'Cross-Origin-Resource-Policy': 'cross-origin',
          'Cache-Control': 'public, max-age=604800',
        });
        if (req.method === 'HEAD') res.end();
        else res.end(buf);
      } catch (err) {
        sendJson(res, err.statusCode || 502, { error: err.message }, {
          'Access-Control-Allow-Origin': '*',
        });
      }
      return;
    }

    // --- Collection Persistence ---
    if (pathname === '/api/collection' && req.method === 'GET') {
      const col = await readCollection();
      sendJson(res, 200, col);
      return;
    }

    if (pathname === '/api/collection' && req.method === 'PUT') {
      const body = await readJsonBody(req);
      if (!body || typeof body !== 'object' || typeof body.entries !== 'object' || Array.isArray(body.entries)) {
        sendJson(res, 400, { error: 'Expected JSON object with an "entries" map' });
        return;
      }

      const saved = await enqueueCollectionWrite(async () => {
        const next = {
          version: Number(body.version) || 1,
          updatedAt: Number(body.updatedAt) || Date.now(),
          entries: body.entries,
        };
        await writeFileAtomic(COLLECTION_FILE, JSON.stringify(next, null, 2));
        return next;
      });

      sendJson(res, 200, {
        ok: true,
        updatedAt: saved.updatedAt,
        entriesCount: Object.keys(saved.entries).length,
      });
      return;
    }

    if (pathname === '/api/collection/upsert' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const saved = await enqueueCollectionWrite(async () => {
        const current = await readCollection();
        const nextEntries = { ...current.entries };

        if (body && typeof body.key === 'string') {
          if (!body.entry || Number(body.entry.quantity) <= 0) {
            delete nextEntries[body.key];
          } else {
            nextEntries[body.key] = body.entry;
          }
        } else if (body && body.entries && typeof body.entries === 'object' && !Array.isArray(body.entries)) {
          for (const [k, v] of Object.entries(body.entries)) {
            if (!v || Number(v.quantity) <= 0) {
              delete nextEntries[k];
            } else {
              nextEntries[k] = v;
            }
          }
        } else {
          throw Object.assign(new Error('Expected { key, entry } or { entries }'), { statusCode: 400 });
        }

        const next = {
          version: current.version || 1,
          updatedAt: Date.now(),
          entries: nextEntries,
        };
        await writeFileAtomic(COLLECTION_FILE, JSON.stringify(next, null, 2));
        return next;
      });

      sendJson(res, 200, {
        ok: true,
        updatedAt: saved.updatedAt,
        entriesCount: Object.keys(saved.entries).length,
      });
      return;
    }

    // Unknown API route
    if (pathname.startsWith('/api/')) {
      sendJson(res, 404, { error: `Unknown API endpoint: ${req.method} ${pathname}` });
      return;
    }

    // Static files + SPA fallback
    if (req.method === 'GET' || req.method === 'HEAD') {
      await serveStaticFile(req, res, pathname);
      return;
    }

    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Method Not Allowed');
  } catch (err) {
    console.error('[server] Error handling request:', req.method, req.url, err);
    if (!res.headersSent) {
      sendJson(res, err.statusCode || 500, { error: err.message || 'Internal Server Error' });
    }
  }
});

async function start() {
  await Promise.all([
    ensureDir(DATA_DIR),
    ensureDir(CACHE_DIR),
    ensureDir(SETS_CACHE_DIR),
    ensureDir(SEARCH_CACHE_DIR),
    ensureDir(IMG_CACHE_DIR),
  ]);

  server.listen(PORT, HOST, () => {
    console.log(`[vault-server] Alfredo's Collection listening on http://localhost:${PORT}`);
  });
}

start().catch((err) => {
  console.error('[vault-server] Failed to start:', err);
  process.exit(1);
});
