/**
 * Alfredo's Collection — Frontend API Client
 * Talks to our local disk-cached backend (/api/ygopro/*) with transparent
 * direct fallback to https://db.ygoprodeck.com/api/v7/* when offline or hosted statically.
 */

import {
  normalizeSetCode,
  matchSetCodes,
  getRarityInfo,
  getCardPriceEur,
  isStaticHost,
  markBackendUnavailable,
} from './contracts.js';
import { store } from './store.js';

const DIRECT_YGOPRO_BASE = 'https://db.ygoprodeck.com/api/v7';

let setsCache = null;
let archetypesCache = null;
const setCardsCache = new Map();

// --- Helpers ---

function extractSetNumberSortKey(setCode = '') {
  const norm = normalizeSetCode(setCode);
  if (norm && !norm.isPrefixOnly && norm.number) {
    const numMatch = norm.number.match(/^(\d+)([A-Z]?)$/);
    if (numMatch) {
      return {
        hasNum: true,
        num: Number(numMatch[1]),
        suffix: numMatch[2] || '',
        raw: setCode,
      };
    }
  }
  const loose = String(setCode || '').match(/(\d{1,4})([A-Z]?)$/);
  if (loose) {
    return {
      hasNum: true,
      num: Number(loose[1]),
      suffix: loose[2] || '',
      raw: setCode,
    };
  }
  return {
    hasNum: false,
    num: 999999,
    suffix: '',
    raw: String(setCode || ''),
  };
}

function compareSetCodesAsc(codeA = '', codeB = '') {
  const a = extractSetNumberSortKey(codeA);
  const b = extractSetNumberSortKey(codeB);
  if (a.hasNum && b.hasNum) {
    if (a.num !== b.num) return a.num - b.num;
    if (a.suffix !== b.suffix) return a.suffix.localeCompare(b.suffix);
  } else if (a.hasNum !== b.hasNum) {
    return a.hasNum ? -1 : 1;
  }
  return a.raw.localeCompare(b.raw);
}

function sameSetName(a, b) {
  return String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
}

function enrichSetCards(rawCards, setName) {
  const enriched = (Array.isArray(rawCards) ? rawCards : []).map((card) => {
    const allSets = Array.isArray(card.card_sets) ? card.card_sets : [];
    const matchingPrints = allSets
      .filter((s) => sameSetName(s.set_name, setName))
      .map((s) => ({
        set_name: s.set_name,
        set_code: s.set_code || '',
        set_rarity: s.set_rarity || 'Common',
        set_rarity_code: s.set_rarity_code || '',
        set_price: s.set_price || '0',
      }))
      .sort((a, b) => {
        const codeDiff = compareSetCodesAsc(a.set_code, b.set_code);
        if (codeDiff !== 0) return codeDiff;
        return getRarityInfo(a.set_rarity).tier - getRarityInfo(b.set_rarity).tier;
      });

    const primaryEntry = matchingPrints[0] || {
      set_name: setName,
      set_code: '',
      set_rarity: 'Common',
      set_rarity_code: '',
      set_price: '0',
    };

    return {
      ...card,
      name: card.name || card.name_en || '',
      name_en: card.name_en || card.name || '',
      setPrints: matchingPrints.length > 0 ? matchingPrints : [primaryEntry],
      setEntry: primaryEntry,
    };
  });

  // Sort cards within the set by card number ascending (001, 002, ...)
  enriched.sort((a, b) => {
    const codeDiff = compareSetCodesAsc(a.setEntry?.set_code, b.setEntry?.set_code);
    if (codeDiff !== 0) return codeDiff;
    return String(a.name || '').localeCompare(String(b.name || ''), 'it');
  });

  return enriched;
}

function mergeBilingualClient(enCards = [], itCards = []) {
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

async function fetchJsonWithTimeout(url, timeoutMs = 15000, allow400Empty = false) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (allow400Empty && (res.status === 400 || res.status === 404)) {
      return { data: [] };
    }
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

function matchesCategoryClient(card, category) {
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

function parseOptNum(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function applyClientFilters(cards, filters = {}) {
  const {
    q = '',
    category = '',
    attribute = '',
    race = '',
    archetype = '',
    setName = '',
    rarity = '',
    banlist = '',
    ownedFilter = 'all',
  } = filters;

  const levelMin = parseOptNum(filters.levelMin);
  const levelMax = parseOptNum(filters.levelMax);
  const scale = parseOptNum(filters.scale);
  const atkMin = parseOptNum(filters.atkMin);
  const atkMax = parseOptNum(filters.atkMax);
  const defMin = parseOptNum(filters.defMin);
  const defMax = parseOptNum(filters.defMax);
  const priceMin = parseOptNum(filters.priceMin);
  const priceMax = parseOptNum(filters.priceMax);

  const qLower = String(q || '').trim().toLowerCase();
  const attrUpper = String(attribute || '').trim().toUpperCase();
  const raceLower = String(race || '').trim().toLowerCase();
  const archLower = String(archetype || '').trim().toLowerCase();
  const rarityLower = String(rarity || '').trim().toLowerCase();
  const banLower = String(banlist || '').trim().toLowerCase();

  return cards.filter((card) => {
    // Collection ownership filter
    if (ownedFilter && ownedFilter !== 'all') {
      const qty = setName
        ? store.getSetCardQty(setName, card.id)
        : store.getCardTotalQty(card.id);
      if (ownedFilter === 'owned' && qty <= 0) return false;
      if (ownedFilter === 'missing' && qty > 0) return false;
      if (ownedFilter === 'duplicates' && qty < 2) return false;
    }

    if (!matchesCategoryClient(card, category)) return false;
    if (attrUpper && String(card.attribute || '').toUpperCase() !== attrUpper) return false;
    if (raceLower && String(card.race || '').toLowerCase() !== raceLower) return false;
    if (archLower && String(card.archetype || '').toLowerCase() !== archLower) return false;

    const lvl = card.level !== undefined ? Number(card.level) : (card.linkval !== undefined ? Number(card.linkval) : null);
    if (levelMin !== null && (lvl === null || lvl < levelMin)) return false;
    if (levelMax !== null && (lvl === null || lvl > levelMax)) return false;
    if (scale !== null && Number(card.scale) !== scale) return false;

    if (atkMin !== null && (card.atk === undefined || card.atk === null || Number(card.atk) < atkMin)) return false;
    if (atkMax !== null && (card.atk === undefined || card.atk === null || Number(card.atk) > atkMax)) return false;
    if (defMin !== null && (card.def === undefined || card.def === null || Number(card.def) < defMin)) return false;
    if (defMax !== null && (card.def === undefined || card.def === null || Number(card.def) > defMax)) return false;

    if (setName) {
      const sets = Array.isArray(card.card_sets) ? card.card_sets : [];
      const inSet = sets.some((s) => sameSetName(s.set_name, setName)) || sameSetName(card.setEntry?.set_name, setName);
      if (!inSet) return false;
    }

    if (rarityLower) {
      const sets = Array.isArray(card.card_sets) ? card.card_sets : [];
      const hasRar = sets.some((s) => String(s.set_rarity || '').toLowerCase().includes(rarityLower))
        || String(card.setEntry?.set_rarity || '').toLowerCase().includes(rarityLower);
      if (!hasRar) return false;
    }

    if (banLower) {
      const bl = card.banlist_info || {};
      const banTcg = String(bl.ban_tcg || '').toLowerCase();
      const banOcg = String(bl.ban_ocg || '').toLowerCase();
      const banGoat = String(bl.ban_goat || '').toLowerCase();
      if (banLower === 'tcg' && !banTcg) return false;
      else if (banLower === 'ocg' && !banOcg) return false;
      else if (banLower === 'goat' && !banGoat) return false;
      else if ((banLower === 'banned' || banLower === 'forbidden') && banTcg !== 'banned' && banTcg !== 'forbidden') return false;
      else if (banLower === 'limited' && banTcg !== 'limited') return false;
      else if (banLower === 'semi-limited' && banTcg !== 'semi-limited') return false;
      else if (banLower === 'unlimited' && banTcg) return false;
    }

    if (priceMin !== null || priceMax !== null) {
      const price = getCardPriceEur(card, card.setEntry);
      if (priceMin !== null && price < priceMin) return false;
      if (priceMax !== null && price > priceMax) return false;
    }

    if (qLower) {
      const normCode = normalizeSetCode(qLower);
      const inName = String(card.name || '').toLowerCase().includes(qLower);
      const inNameEn = String(card.name_en || '').toLowerCase().includes(qLower);
      const inDesc = String(card.desc || '').toLowerCase().includes(qLower);
      const inDescEn = String(card.desc_en || '').toLowerCase().includes(qLower);
      const inId = String(card.id || '').includes(qLower);
      const inCode = Array.isArray(card.card_sets) && card.card_sets.some((s) =>
        String(s.set_code || '').toLowerCase().includes(qLower) || (normCode && matchSetCodes(s.set_code, qLower))
      );
      if (!inName && !inNameEn && !inDesc && !inDescEn && !inId && !inCode) return false;
    }

    return true;
  });
}

function sortCardsClient(cards, sort = 'relevance', q = '') {
  const list = [...cards];
  const qLower = String(q || '').trim().toLowerCase();

  switch (sort) {
    case 'name_asc':
      return list.sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'it'));
    case 'name_desc':
      return list.sort((a, b) => String(b.name || '').localeCompare(String(a.name || ''), 'it'));
    case 'price_desc':
      return list.sort((a, b) => getCardPriceEur(b, b.setEntry) - getCardPriceEur(a, a.setEntry));
    case 'price_asc':
      return list.sort((a, b) => getCardPriceEur(a, a.setEntry) - getCardPriceEur(b, b.setEntry));
    case 'atk_desc':
      return list.sort((a, b) => Number(b.atk ?? -1) - Number(a.atk ?? -1));
    case 'atk_asc':
      return list.sort((a, b) => Number(a.atk ?? 999999) - Number(b.atk ?? 999999));
    case 'def_desc':
      return list.sort((a, b) => Number(b.def ?? -1) - Number(a.def ?? -1));
    case 'level_desc':
      return list.sort((a, b) => Number(b.level ?? b.linkval ?? -1) - Number(a.level ?? a.linkval ?? -1));
    case 'level_asc':
      return list.sort((a, b) => Number(a.level ?? a.linkval ?? 99) - Number(b.level ?? b.linkval ?? 99));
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

async function fetchCardsByIds(ids) {
  const uniqueIds = Array.from(new Set(ids.map((id) => Number(id)).filter((n) => Number.isFinite(n) && n > 0)));
  if (uniqueIds.length === 0) return [];

  const allCards = [];
  const batchSize = 80;

  for (let i = 0; i < uniqueIds.length; i += batchSize) {
    const batch = uniqueIds.slice(i, i + batchSize).join(',');
    if (!isStaticHost()) {
      try {
        const res = await fetchJsonWithTimeout(`./api/ygopro/search?ids=${encodeURIComponent(batch)}&limit=${batchSize}`);
        if (Array.isArray(res?.data)) {
          allCards.push(...res.data);
          continue;
        }
      } catch {
        // Fallback to direct YGOPRODeck
      }
    }

    try {
      const [enRes, itRes] = await Promise.all([
        fetchJsonWithTimeout(`${DIRECT_YGOPRO_BASE}/cardinfo.php?id=${encodeURIComponent(batch)}`, 15000, true).catch(() => ({ data: [] })),
        fetchJsonWithTimeout(`${DIRECT_YGOPRO_BASE}/cardinfo.php?id=${encodeURIComponent(batch)}&language=it`, 15000, true).catch(() => ({ data: [] })),
      ]);
      allCards.push(...mergeBilingualClient(enRes?.data || [], itRes?.data || []));
    } catch {
      // Offline -> will synthesize from local store entries
    }
  }

  return allCards;
}

function buildSyntheticCardsFromStore(entries) {
  const byId = new Map();
  for (const e of entries) {
    if (!byId.has(e.cardId)) {
      byId.set(e.cardId, {
        id: e.cardId,
        name: e.name,
        name_en: e.nameEn || e.name,
        type: e.type || '',
        frameType: e.frameType || '',
        attribute: e.attribute || '',
        race: e.race || '',
        archetype: e.archetype || '',
        desc: '',
        card_sets: [],
        card_prices: [{ cardmarket_price: String(e.unitPriceEur || 0) }],
        card_images: [{ id: e.imageId || e.cardId }],
      });
    }
    const card = byId.get(e.cardId);
    if (e.setName || e.setCode) {
      card.card_sets.push({
        set_name: e.setName,
        set_code: e.setCode,
        set_rarity: e.rarity,
        set_rarity_code: e.rarityCode || '',
        set_price: String(e.unitPriceEur || 0),
      });
    }
  }
  return Array.from(byId.values());
}

async function directSearchFallback(filters) {
  if (filters.q) {
    const norm = normalizeSetCode(filters.q.trim());
    if (norm && !norm.isPrefixOnly) {
      const byCode = await api.lookupByCodeOrPasscode(filters.q.trim(), { skipSearchFallback: true });
      if (byCode.length > 0) return byCode;
    }
  }
  const qs = new URLSearchParams();
  if (filters.q) {
    if (/^\d{5,9}$/.test(filters.q.trim())) {
      qs.set('id', filters.q.trim());
    } else {
      qs.set('fname', filters.q.trim());
    }
  }
  if (filters.attribute) qs.set('attribute', filters.attribute.toUpperCase());
  if (filters.race) qs.set('race', filters.race);
  if (filters.archetype) qs.set('archetype', filters.archetype);
  if (filters.setName) qs.set('cardset', filters.setName);
  if (filters.scale !== undefined && filters.scale !== '' && filters.scale !== null) qs.set('scale', String(filters.scale));
  if (filters.category === 'Spell Card' || filters.category === 'Trap Card') qs.set('type', filters.category);

  if (Array.from(qs.keys()).length === 0) {
    qs.set('sort', 'new');
    qs.set('num', '120');
    qs.set('offset', '0');
  }

  const qsIt = new URLSearchParams(qs);
  qsIt.set('language', 'it');

  const [enRes, itRes] = await Promise.all([
    fetchJsonWithTimeout(`${DIRECT_YGOPRO_BASE}/cardinfo.php?${qs.toString()}`, 15000, true).catch(() => ({ data: [] })),
    fetchJsonWithTimeout(`${DIRECT_YGOPRO_BASE}/cardinfo.php?${qsIt.toString()}`, 15000, true).catch(() => ({ data: [] })),
  ]);

  return mergeBilingualClient(enRes?.data || [], itRes?.data || []);
}

// --- Exported API Client ---

export const api = {
  async getSets({ forceRefresh = false } = {}) {
    if (setsCache && !forceRefresh) return setsCache;

    if (!isStaticHost()) {
      try {
        const url = `./api/ygopro/sets${forceRefresh ? '?refresh=1' : ''}`;
        const data = await fetchJsonWithTimeout(url);
        if (Array.isArray(data)) {
          setsCache = data;
          return data;
        }
      } catch {
        markBackendUnavailable();
      }
    }

    const raw = await fetchJsonWithTimeout(`${DIRECT_YGOPRO_BASE}/cardsets.php`);
    const list = Array.isArray(raw) ? raw : [];
    list.sort((a, b) => {
      const da = a?.tcg_date ? String(a.tcg_date) : '';
      const db = b?.tcg_date ? String(b.tcg_date) : '';
      if (da && db && da !== db) return db.localeCompare(da);
      if (da && !db) return -1;
      if (!da && db) return 1;
      return String(a?.set_name || '').localeCompare(String(b?.set_name || ''));
    });
    setsCache = list;
    return list;
  },

  async getSetCards(setName, { forceRefresh = false } = {}) {
    const cleanName = String(setName || '').trim();
    if (!cleanName) return [];

    const cacheKey = cleanName.toLowerCase();
    if (setCardsCache.has(cacheKey) && !forceRefresh) {
      return setCardsCache.get(cacheKey);
    }

    let rawCards = null;
    if (!isStaticHost()) {
      try {
        const url = `./api/ygopro/set-cards?name=${encodeURIComponent(cleanName)}${forceRefresh ? '&refresh=1' : ''}`;
        const res = await fetchJsonWithTimeout(url);
        rawCards = Array.isArray(res) ? res : (Array.isArray(res?.data) ? res.data : null);
      } catch {
        markBackendUnavailable();
      }
    }

    if (!rawCards) {
      const encoded = encodeURIComponent(cleanName);
      const [enRes, itRes] = await Promise.all([
        fetchJsonWithTimeout(`${DIRECT_YGOPRO_BASE}/cardinfo.php?cardset=${encoded}`, 18000, true).catch(() => ({ data: [] })),
        fetchJsonWithTimeout(`${DIRECT_YGOPRO_BASE}/cardinfo.php?cardset=${encoded}&language=it`, 18000, true).catch(() => ({ data: [] })),
      ]);
      rawCards = mergeBilingualClient(enRes?.data || [], itRes?.data || []);
    }

    const enriched = enrichSetCards(rawCards, cleanName);
    setCardsCache.set(cacheKey, enriched);
    return enriched;
  },

  async getArchetypes() {
    if (archetypesCache) return archetypesCache;

    if (!isStaticHost()) {
      try {
        const data = await fetchJsonWithTimeout('./api/ygopro/archetypes');
        if (Array.isArray(data)) {
          const list = data
            .map((item) => (typeof item === 'string' ? item : item?.archetype_name))
            .filter(Boolean)
            .sort((a, b) => a.localeCompare(b));
          archetypesCache = list;
          return list;
        }
      } catch {
        markBackendUnavailable();
      }
    }

    const raw = await fetchJsonWithTimeout(`${DIRECT_YGOPRO_BASE}/archetypes.php`);
    const list = (Array.isArray(raw) ? raw : [])
      .map((item) => (typeof item === 'string' ? item : item?.archetype_name))
      .filter(Boolean)
      .sort((a, b) => a.localeCompare(b));
    archetypesCache = list;
    return list;
  },

  async searchCards(filters = {}) {
    const limit = Math.min(Math.max(Number(filters.limit) || 60, 1), 500);
    const offset = Math.max(Number(filters.offset) || 0, 0);
    const ownedFilter = filters.ownedFilter || 'all';
    const sort = filters.sort || 'relevance';

    // Fast path 1: searching within a specific setName -> use enriched cached set cards!
    if (filters.setName) {
      const setCards = await this.getSetCards(filters.setName);
      const filtered = sortCardsClient(applyClientFilters(setCards, filters), sort, filters.q);
      return {
        data: filtered.slice(offset, offset + limit),
        total: filtered.length,
      };
    }

    // Fast path 2: owned or duplicates filter -> query directly from user's collection IDs!
    if (ownedFilter === 'owned' || ownedFilter === 'duplicates') {
      const entries = store.getAllEntries();
      const matchingIds = Array.from(
        new Set(
          entries
            .map((e) => e.cardId)
            .filter((cid) =>
              ownedFilter === 'duplicates'
                ? store.getCardTotalQty(cid) >= 2
                : store.getCardTotalQty(cid) > 0
            )
        )
      );

      if (matchingIds.length === 0) {
        return { data: [], total: 0 };
      }

      let hydrated = await fetchCardsByIds(matchingIds);
      if (hydrated.length === 0) {
        hydrated = buildSyntheticCardsFromStore(entries);
      }
      const filtered = sortCardsClient(applyClientFilters(hydrated, filters), sort, filters.q);
      return {
        data: filtered.slice(offset, offset + limit),
        total: filtered.length,
      };
    }

    // General backend search
    const params = new URLSearchParams();
    const forwardKeys = [
      'q',
      'category',
      'attribute',
      'race',
      'levelMin',
      'levelMax',
      'scale',
      'atkMin',
      'atkMax',
      'defMin',
      'defMax',
      'archetype',
      'setName',
      'rarity',
      'banlist',
      'priceMin',
      'priceMax',
      'sort',
    ];
    for (const k of forwardKeys) {
      const val = filters[k];
      if (val !== undefined && val !== null && String(val).trim() !== '') {
        params.set(k, String(val).trim());
      }
    }

    // When filtering 'missing' locally, request a larger slice so pagination stays accurate
    const needsLocalOwnedFilter = ownedFilter === 'missing';
    params.set('limit', String(needsLocalOwnedFilter ? 500 : limit));
    params.set('offset', String(needsLocalOwnedFilter ? 0 : offset));

    if (!isStaticHost()) {
      try {
        const res = await fetchJsonWithTimeout(`./api/ygopro/search?${params.toString()}`);
        const list = Array.isArray(res?.data) ? res.data : [];

        if (needsLocalOwnedFilter) {
          const missingOnly = list.filter((c) => !store.isCardOwned(c.id));
          return {
            data: missingOnly.slice(offset, offset + limit),
            total: missingOnly.length,
          };
        }

        return {
          data: list,
          total: Number(res?.total ?? list.length),
        };
      } catch {
        markBackendUnavailable();
      }
    }

    const raw = await directSearchFallback(filters);
    const filtered = sortCardsClient(applyClientFilters(raw, filters), sort, filters.q);
    return {
      data: filtered.slice(offset, offset + limit),
      total: filtered.length,
    };
  },

  async lookupByCodeOrPasscode(query, { skipSearchFallback = false } = {}) {
    const clean = String(query || '').trim();
    if (!clean) return [];

    // 1. Try local backend search first (handles passcode, normalized set code incl. IT legacy, & bilingual name)
    if (!isStaticHost()) {
      try {
        const res = await fetchJsonWithTimeout(
          `./api/ygopro/search?q=${encodeURIComponent(clean)}&limit=25`
        );
        const data = Array.isArray(res?.data) ? res.data : [];
        if (data.length > 0) {
          return prioritizeLookupMatches(data, clean);
        }
      } catch {
        markBackendUnavailable();
      }
    }

    // 2. Direct fallback for passcode or name
    if (/^\d{5,9}$/.test(clean)) {
      const cards = await fetchCardsByIds([clean]);
      return cards;
    }

    const norm = normalizeSetCode(clean);
    if (norm && !norm.isPrefixOnly) {
      // Resolve via cached sets directly (check all sets sharing that set_code prefix, e.g. CT10 Wave 1 & Wave 2)
      try {
        const sets = await this.getSets();
        const matchingSets = sets.filter(
          (s) =>
            String(s.set_code || '').toUpperCase() === norm.mappedPrefix ||
            String(s.set_code || '').toUpperCase() === norm.prefix
        );
        for (const matchSet of matchingSets.slice(0, 4)) {
          const setCards = await this.getSetCards(matchSet.set_name);
          const hits = setCards.filter((c) =>
            (c.card_sets || []).some((cs) => matchSetCodes(cs.set_code, clean))
          );
          if (hits.length > 0) return prioritizeLookupMatches(hits, clean);
        }
      } catch {
        // Ignore and fall back to name search
      }
      if (skipSearchFallback) return [];
    }

    if (skipSearchFallback) return [];
    const { data } = await this.searchCards({ q: clean, limit: 20 });
    return prioritizeLookupMatches(data, clean);
  },
};

function prioritizeLookupMatches(cards, query) {
  const norm = normalizeSetCode(query);
  if (!norm || norm.isPrefixOnly) return cards;

  return cards.map((card) => {
    const prints = Array.isArray(card.card_sets) ? card.card_sets : [];
    const matched = prints.find((s) => matchSetCodes(s.set_code, query));
    if (matched) {
      return {
        ...card,
        setEntry: matched,
      };
    }
    return card;
  });
}
