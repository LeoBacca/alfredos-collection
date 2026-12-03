/**
 * Alfredo's Collection — IndexedDB Collection Store & Background Server Sync
 * Persists locally in IndexedDB ("alfredo_ygo_vault_v1") for offline iOS PWA reliability
 * and syncs asynchronously with /api/collection without ever losing entries.
 */

import {
  VAULT_EVENTS,
  vaultBus,
  getCardPriceEur,
  matchSetCodes,
  getRarityInfo,
  isStaticHost,
  markBackendUnavailable,
} from './contracts.js';

const DB_NAME = 'alfredo_ygo_vault_v1';
const DB_VERSION = 1;
const STORE_ENTRIES = 'entries';
const STORE_META = 'meta';
const LOCAL_STORAGE_FALLBACK_KEY = 'alfredo_ygo_vault_v1_fallback';

let dbInstance = null;
let initPromise = null;
let ready = false;

/** @type {Map<string, any>} */
const entriesMap = new Map();
/** @type {Record<string, number>} */
let deletedKeys = {};
let localUpdatedAt = 0;

let syncTimer = null;
let syncInFlight = false;
let syncQueued = false;

// --- Variant Key Helper ---

export function buildVariantKey({
  cardId,
  setCode = 'ANY',
  rarity = 'Common',
  edition = '1st',
  condition = 'NM',
  language = 'IT',
}) {
  const id = String(cardId ?? '').trim();
  const code = String(setCode || 'ANY').trim() || 'ANY';
  const rar = String(rarity || 'Common').trim() || 'Common';
  const ed = String(edition || '1st').trim() || '1st';
  const cond = String(condition || 'NM').trim() || 'NM';
  const lang = String(language || 'IT').trim() || 'IT';
  return `${id}::${code}::${rar}::${ed}::${cond}::${lang}`;
}

function normalizeEntry(raw, fallbackKey = null) {
  if (!raw || typeof raw !== 'object') return null;
  const cardId = Number(raw.cardId ?? raw.id);
  const quantity = Math.floor(Number(raw.quantity ?? 0));
  if (!Number.isFinite(cardId) || cardId <= 0 || !Number.isFinite(quantity) || quantity <= 0) {
    return null;
  }

  const setCode = String(raw.setCode || raw.set_code || 'ANY').trim() || 'ANY';
  const rarity = String(raw.rarity || raw.set_rarity || 'Common').trim() || 'Common';
  const edition = String(raw.edition || '1st').trim() || '1st';
  const condition = String(raw.condition || 'NM').trim() || 'NM';
  const language = String(raw.language || 'IT').trim() || 'IT';

  const key = raw.key || fallbackKey || buildVariantKey({
    cardId,
    setCode,
    rarity,
    edition,
    condition,
    language,
  });

  const now = Date.now();
  return {
    key,
    cardId,
    name: String(raw.name || raw.nameEn || `Card #${cardId}`),
    nameEn: String(raw.nameEn || raw.name_en || raw.name || `Card #${cardId}`),
    type: String(raw.type || ''),
    frameType: String(raw.frameType || ''),
    attribute: String(raw.attribute || ''),
    race: String(raw.race || ''),
    archetype: String(raw.archetype || ''),
    setName: String(raw.setName || raw.set_name || ''),
    setCode,
    rarity,
    rarityCode: String(raw.rarityCode || raw.set_rarity_code || ''),
    condition,
    edition,
    language,
    quantity,
    unitPriceEur: Number(raw.unitPriceEur ?? raw.unit_price_eur ?? 0) || 0,
    notes: String(raw.notes || ''),
    imageId: Number(raw.imageId || cardId) || cardId,
    addedAt: Number(raw.addedAt) || now,
    updatedAt: Number(raw.updatedAt) || now,
  };
}

// --- IndexedDB Layer (with graceful localStorage fallback) ---

function openDatabase() {
  return new Promise((resolve) => {
    if (typeof indexedDB === 'undefined') {
      resolve(null);
      return;
    }
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_ENTRIES)) {
          db.createObjectStore(STORE_ENTRIES, { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains(STORE_META)) {
          db.createObjectStore(STORE_META, { keyPath: 'id' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

function idbGetAll(db, storeName) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly');
    const req = tx.objectStore(storeName).getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

function idbGet(db, storeName, key) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly');
    const req = tx.objectStore(storeName).get(key);
    req.onsuccess = () => resolve(req.result ?? null);
    req.onerror = () => reject(req.error);
  });
}

function saveLocalFallback() {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(
      LOCAL_STORAGE_FALLBACK_KEY,
      JSON.stringify({
        updatedAt: localUpdatedAt,
        deletedKeys,
        entries: Object.fromEntries(entriesMap),
      })
    );
  } catch {
    // Ignore storage quota errors
  }
}

function loadLocalFallback() {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(LOCAL_STORAGE_FALLBACK_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

async function persistEntryToIdb(entry, removedKey = null) {
  if (!dbInstance) {
    saveLocalFallback();
    return;
  }
  await new Promise((resolve, reject) => {
    const tx = dbInstance.transaction([STORE_ENTRIES, STORE_META], 'readwrite');
    const eStore = tx.objectStore(STORE_ENTRIES);
    const mStore = tx.objectStore(STORE_META);

    if (removedKey) {
      eStore.delete(removedKey);
    } else if (entry) {
      eStore.put(entry);
    }

    mStore.put({
      id: 'sync_state',
      updatedAt: localUpdatedAt,
      deletedKeys,
    });

    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  }).catch(() => {
    saveLocalFallback();
  });
}

async function persistAllToIdb() {
  if (!dbInstance) {
    saveLocalFallback();
    return;
  }
  await new Promise((resolve, reject) => {
    const tx = dbInstance.transaction([STORE_ENTRIES, STORE_META], 'readwrite');
    const eStore = tx.objectStore(STORE_ENTRIES);
    const mStore = tx.objectStore(STORE_META);

    eStore.clear();
    for (const entry of entriesMap.values()) {
      eStore.put(entry);
    }
    mStore.put({
      id: 'sync_state',
      updatedAt: localUpdatedAt,
      deletedKeys,
    });

    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  }).catch(() => {
    saveLocalFallback();
  });
}

// --- Events & Server Sync ---

function emitCollectionUpdated() {
  let totalCopies = 0;
  for (const e of entriesMap.values()) totalCopies += e.quantity;
  vaultBus.emit(VAULT_EVENTS.COLLECTION_UPDATED, {
    entriesCount: entriesMap.size,
    totalCopies,
    updatedAt: localUpdatedAt,
  });
}

function emitSyncStatus(state, extra = {}) {
  vaultBus.emit(VAULT_EVENTS.SYNC_STATUS, {
    state,
    updatedAt: localUpdatedAt,
    ...extra,
  });
}

async function pushCollectionToServer() {
  if (isStaticHost()) {
    emitSyncStatus('synced', { message: 'Salvato su dispositivo' });
    return;
  }
  if (syncInFlight) {
    syncQueued = true;
    return;
  }
  syncInFlight = true;
  emitSyncStatus('syncing');

  try {
    const payload = {
      version: 1,
      updatedAt: localUpdatedAt || Date.now(),
      entries: Object.fromEntries(entriesMap),
    };

    const res = await fetch('./api/collection', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

    if (res.status === 404 || res.status === 405) {
      markBackendUnavailable();
      emitSyncStatus('synced', { message: 'Salvato su dispositivo' });
      return;
    }
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    emitSyncStatus('synced');
  } catch (err) {
    emitSyncStatus('offline', { error: err?.message || 'Offline' });
  } finally {
    syncInFlight = false;
    if (syncQueued) {
      syncQueued = false;
      scheduleServerSync(250);
    }
  }
}

function scheduleServerSync(delayMs = 300) {
  if (syncTimer) clearTimeout(syncTimer);
  syncTimer = setTimeout(() => {
    syncTimer = null;
    pushCollectionToServer();
  }, delayMs);
}

async function pullAndMergeFromServer() {
  if (isStaticHost()) {
    emitSyncStatus('synced', { message: 'Salvato su dispositivo' });
    return;
  }
  emitSyncStatus('syncing');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3500);

  try {
    const res = await fetch('./api/collection', {
      headers: { Accept: 'application/json' },
      cache: 'no-store',
      signal: controller.signal,
    });
    if (res.status === 404 || res.status === 405) {
      markBackendUnavailable();
      emitSyncStatus('synced', { message: 'Salvato su dispositivo' });
      return;
    }
    if (!res.ok) {
      emitSyncStatus('offline', { error: `HTTP ${res.status}` });
      return;
    }

    const remote = await res.json();
    const remoteEntriesObj = remote?.entries && typeof remote.entries === 'object' ? remote.entries : {};
    const remoteKeys = Object.keys(remoteEntriesObj);

    let localChanged = false;
    let shouldPushBack = false;

    // 1. Merge remote entries into local (keep newer updatedAt, respect newer local tombstones)
    for (const key of remoteKeys) {
      const normalizedRemote = normalizeEntry(remoteEntriesObj[key], key);
      if (!normalizedRemote) continue;

      const localEntry = entriesMap.get(normalizedRemote.key);
      const localDeletedAt = deletedKeys[normalizedRemote.key] || 0;

      if (!localEntry) {
        if (localDeletedAt > normalizedRemote.updatedAt) {
          // Local explicitly deleted this entry more recently -> push deletion to server
          shouldPushBack = true;
        } else {
          entriesMap.set(normalizedRemote.key, normalizedRemote);
          delete deletedKeys[normalizedRemote.key];
          localChanged = true;
        }
      } else if (normalizedRemote.updatedAt > localEntry.updatedAt) {
        entriesMap.set(normalizedRemote.key, normalizedRemote);
        localChanged = true;
      } else if (localEntry.updatedAt > normalizedRemote.updatedAt) {
        shouldPushBack = true;
      }
    }

    // 2. Check if local has entries missing on server
    for (const key of entriesMap.keys()) {
      if (!Object.prototype.hasOwnProperty.call(remoteEntriesObj, key)) {
        shouldPushBack = true;
      }
    }

    if (localChanged) {
      localUpdatedAt = Math.max(localUpdatedAt, Number(remote?.updatedAt) || Date.now());
      await persistAllToIdb();
      emitCollectionUpdated();
    }

    if (shouldPushBack) {
      await pushCollectionToServer();
    } else {
      emitSyncStatus('synced');
    }
  } catch (err) {
    emitSyncStatus('offline', { error: err?.message || 'Offline' });
  } finally {
    clearTimeout(timer);
  }
}

// --- Matching Helpers ---

function sameSetName(a, b) {
  if (!a || !b) return false;
  return String(a).trim().toLowerCase() === String(b).trim().toLowerCase();
}

function entryMatchesSet(entry, setName, setCardsPrints = null) {
  if (sameSetName(entry.setName, setName)) return true;
  if (setCardsPrints && entry.setCode && entry.setCode !== 'ANY') {
    return setCardsPrints.some((p) => matchSetCodes(entry.setCode, p.set_code));
  }
  return false;
}

function csvEscape(value) {
  const str = String(value ?? '');
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

// --- Exported Store API ---

export const store = {
  async init() {
    if (initPromise) return initPromise;

    initPromise = (async () => {
      dbInstance = await openDatabase();
      entriesMap.clear();

      if (dbInstance) {
        try {
          const [storedEntries, syncMeta] = await Promise.all([
            idbGetAll(dbInstance, STORE_ENTRIES),
            idbGet(dbInstance, STORE_META, 'sync_state'),
          ]);

          for (const raw of storedEntries) {
            const norm = normalizeEntry(raw, raw?.key);
            if (norm) entriesMap.set(norm.key, norm);
          }

          if (syncMeta) {
            localUpdatedAt = Number(syncMeta.updatedAt) || 0;
            deletedKeys = syncMeta.deletedKeys && typeof syncMeta.deletedKeys === 'object'
              ? { ...syncMeta.deletedKeys }
              : {};
          }
        } catch {
          // Fallback if IDB read fails
        }
      } else {
        const fb = loadLocalFallback();
        if (fb && fb.entries) {
          localUpdatedAt = Number(fb.updatedAt) || 0;
          deletedKeys = fb.deletedKeys || {};
          for (const [k, raw] of Object.entries(fb.entries)) {
            const norm = normalizeEntry(raw, k);
            if (norm) entriesMap.set(norm.key, norm);
          }
        }
      }

      ready = true;
      emitCollectionUpdated();

      // Sync with backend server (smart merge without losing local or remote data)
      await pullAndMergeFromServer();
      return store;
    })();

    return initPromise;
  },

  isReady() {
    return ready;
  },

  getAllEntries() {
    return Array.from(entriesMap.values()).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  },

  getCardTotalQty(cardId) {
    const targetId = Number(cardId);
    if (!Number.isFinite(targetId)) return 0;
    let total = 0;
    for (const entry of entriesMap.values()) {
      if (entry.cardId === targetId) total += entry.quantity;
    }
    return total;
  },

  isCardOwned(cardId) {
    return this.getCardTotalQty(cardId) > 0;
  },

  getSetCardQty(setName, cardId, setCode = null, rarity = null) {
    const targetId = Number(cardId);
    if (!Number.isFinite(targetId)) return 0;
    const rarityLower = rarity ? String(rarity).trim().toLowerCase() : null;

    let total = 0;
    for (const entry of entriesMap.values()) {
      if (entry.cardId !== targetId) continue;

      if (setName) {
        const nameMatch = sameSetName(entry.setName, setName);
        const codeMatch = setCode && entry.setCode !== 'ANY' && matchSetCodes(entry.setCode, setCode);
        if (!nameMatch && !codeMatch) continue;
      }

      if (setCode) {
        const exactCode = String(entry.setCode || '').toUpperCase() === String(setCode).toUpperCase();
        if (!exactCode && !matchSetCodes(entry.setCode, setCode)) continue;
      }

      if (rarityLower) {
        if (String(entry.rarity || '').trim().toLowerCase() !== rarityLower) continue;
      }

      total += entry.quantity;
    }
    return total;
  },

  getCardVariants(cardId, setName = null) {
    const targetId = Number(cardId);
    if (!Number.isFinite(targetId)) return [];
    const results = [];
    for (const entry of entriesMap.values()) {
      if (entry.cardId !== targetId) continue;
      if (setName && !sameSetName(entry.setName, setName)) continue;
      results.push(entry);
    }
    return results.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  },

  async adjustCard({
    card,
    setEntry = null,
    quantityDelta = 1,
    condition = 'NM',
    edition = '1st',
    language = 'IT',
    notes = '',
  }) {
    if (!card) return null;
    const cardId = Number(card.id ?? card.cardId);
    if (!Number.isFinite(cardId) || cardId <= 0) return null;

    const effectiveSetEntry = setEntry || card.setEntry || card.card_sets?.[0] || null;
    const setCode = effectiveSetEntry?.set_code || card.setCode || 'ANY';
    const rarity = effectiveSetEntry?.set_rarity || card.rarity || 'Common';

    const key = buildVariantKey({ cardId, setCode, rarity, edition, condition, language });
    const existing = entriesMap.get(key);
    const nextQty = Math.max(0, (existing?.quantity || 0) + Number(quantityDelta || 0));

    return this.setExactQuantity({
      card,
      setEntry: effectiveSetEntry,
      quantity: nextQty,
      condition,
      edition,
      language,
      notes: notes !== '' ? notes : (existing?.notes || ''),
    });
  },

  async setExactQuantity({
    card,
    setEntry = null,
    quantity,
    condition = 'NM',
    edition = '1st',
    language = 'IT',
    notes = '',
  }) {
    if (!card) return null;
    const cardId = Number(card.id ?? card.cardId);
    if (!Number.isFinite(cardId) || cardId <= 0) return null;

    const effectiveSetEntry = setEntry || card.setEntry || card.card_sets?.[0] || null;
    const setName = effectiveSetEntry?.set_name || card.setName || '';
    const setCode = effectiveSetEntry?.set_code || card.setCode || 'ANY';
    const rarity = effectiveSetEntry?.set_rarity || card.rarity || 'Common';
    const rarityCode = effectiveSetEntry?.set_rarity_code || card.rarityCode || '';

    const key = buildVariantKey({ cardId, setCode, rarity, edition, condition, language });
    const now = Date.now();
    const cleanQty = Math.max(0, Math.floor(Number(quantity) || 0));

    localUpdatedAt = now;

    if (cleanQty <= 0) {
      if (entriesMap.has(key)) {
        entriesMap.delete(key);
      }
      deletedKeys[key] = now;
      await persistEntryToIdb(null, key);
      emitCollectionUpdated();
      scheduleServerSync(250);
      return null;
    }

    const existing = entriesMap.get(key);
    const computedPrice = getCardPriceEur(card, effectiveSetEntry);
    const unitPriceEur = computedPrice > 0 ? computedPrice : (existing?.unitPriceEur || Number(card.unitPriceEur) || 0);

    const entry = {
      key,
      cardId,
      name: card.name || existing?.name || `Card #${cardId}`,
      nameEn: card.name_en || card.nameEn || existing?.nameEn || card.name || `Card #${cardId}`,
      type: card.type || existing?.type || '',
      frameType: card.frameType || existing?.frameType || '',
      attribute: card.attribute || existing?.attribute || '',
      race: card.race || existing?.race || '',
      archetype: card.archetype || existing?.archetype || '',
      setName: setName || existing?.setName || '',
      setCode,
      rarity,
      rarityCode,
      condition: condition || 'NM',
      edition: edition || '1st',
      language: language || 'IT',
      quantity: cleanQty,
      unitPriceEur,
      notes: notes ?? existing?.notes ?? '',
      imageId: Number(card.card_images?.[0]?.id || card.imageId || existing?.imageId || cardId),
      addedAt: existing?.addedAt || now,
      updatedAt: now,
    };

    entriesMap.set(key, entry);
    delete deletedKeys[key];

    await persistEntryToIdb(entry);
    emitCollectionUpdated();
    scheduleServerSync(250);
    return entry;
  },

  getSetProgress(setName, setCards = null, mode = 'unique') {
    const cleanSetName = String(setName || '').trim();
    const setEntries = [];

    if (Array.isArray(setCards) && setCards.length > 0) {
      const cardIdSet = new Set(setCards.map((c) => Number(c.id)));
      const printsByCardId = new Map();
      const priceByCardId = new Map();

      let totalPrints = 0;
      for (const card of setCards) {
        const prints = Array.isArray(card.setPrints) && card.setPrints.length > 0
          ? card.setPrints
          : (card.setEntry ? [card.setEntry] : (card.card_sets || []).filter((s) => sameSetName(s.set_name, cleanSetName)));
        const effectivePrints = prints.length > 0 ? prints : [{ set_name: cleanSetName, set_code: 'ANY', set_rarity: 'Common' }];
        printsByCardId.set(Number(card.id), effectivePrints);
        priceByCardId.set(Number(card.id), getCardPriceEur(card, effectivePrints[0]));
        totalPrints += effectivePrints.length;
      }

      // Collect all collection entries that belong to this expansion
      for (const entry of entriesMap.values()) {
        if (!cardIdSet.has(entry.cardId) && !sameSetName(entry.setName, cleanSetName)) continue;
        const prints = printsByCardId.get(entry.cardId) || null;
        if (entryMatchesSet(entry, cleanSetName, prints)) {
          setEntries.push(entry);
        }
      }

      let ownedUnique = 0;
      let ownedPrints = 0;

      for (const card of setCards) {
        const cid = Number(card.id);
        const cardEntries = setEntries.filter((e) => e.cardId === cid && e.quantity > 0);
        if (cardEntries.length > 0) {
          ownedUnique += 1;
        }

        const prints = printsByCardId.get(cid) || [];
        for (const print of prints) {
          const printRar = String(print.set_rarity || 'Common').trim().toLowerCase();
          const hasPrint = cardEntries.some((e) => {
            const rarMatch = String(e.rarity || 'Common').trim().toLowerCase() === printRar;
            if (!rarMatch) return false;
            if (!print.set_code || print.set_code === 'ANY') return true;
            return (
              String(e.setCode || '').toUpperCase() === String(print.set_code).toUpperCase() ||
              matchSetCodes(e.setCode, print.set_code)
            );
          });
          if (hasPrint) ownedPrints += 1;
        }
      }

      let totalCopies = 0;
      let estimatedValueEur = 0;
      for (const entry of setEntries) {
        totalCopies += entry.quantity;
        const unit = entry.unitPriceEur > 0 ? entry.unitPriceEur : (priceByCardId.get(entry.cardId) || 0);
        estimatedValueEur += unit * entry.quantity;
      }

      const totalUnique = setCards.length;
      const pctUnique = totalUnique > 0 ? Math.round((ownedUnique / totalUnique) * 1000) / 10 : 0;
      const pctPrints = totalPrints > 0 ? Math.round((ownedPrints / totalPrints) * 1000) / 10 : 0;

      return {
        mode,
        ownedUnique,
        totalUnique,
        pctUnique,
        ownedPrints,
        totalPrints,
        pctPrints,
        totalCopies,
        estimatedValueEur: Math.round(estimatedValueEur * 100) / 100,
      };
    }

    // Overview calculation when full setCards list hasn't been loaded yet
    const uniqueCardIds = new Set();
    const uniquePrints = new Set();
    let totalCopies = 0;
    let estimatedValueEur = 0;

    for (const entry of entriesMap.values()) {
      if (!sameSetName(entry.setName, cleanSetName)) continue;
      uniqueCardIds.add(entry.cardId);
      uniquePrints.add(`${entry.cardId}::${entry.setCode}::${String(entry.rarity || '').toLowerCase()}`);
      totalCopies += entry.quantity;
      estimatedValueEur += (entry.unitPriceEur || 0) * entry.quantity;
    }

    const totalUnique = typeof setCards === 'number' && setCards > 0 ? setCards : 0;
    const ownedUnique = uniqueCardIds.size;
    const ownedPrints = uniquePrints.size;
    const pctUnique = totalUnique > 0 ? Math.min(100, Math.round((ownedUnique / totalUnique) * 1000) / 10) : 0;

    return {
      mode,
      ownedUnique,
      totalUnique,
      pctUnique,
      ownedPrints,
      totalPrints: 0,
      pctPrints: 0,
      totalCopies,
      estimatedValueEur: Math.round(estimatedValueEur * 100) / 100,
    };
  },

  getPortfolioStats() {
    const all = this.getAllEntries();
    const uniqueCardIds = new Set();
    const setsStarted = new Set();
    const rarityBuckets = new Map();

    let totalCopies = 0;
    let estimatedValueEur = 0;

    for (const entry of all) {
      uniqueCardIds.add(entry.cardId);
      if (entry.setName) setsStarted.add(entry.setName);

      const qty = entry.quantity || 0;
      const val = (entry.unitPriceEur || 0) * qty;
      totalCopies += qty;
      estimatedValueEur += val;

      const rInfo = getRarityInfo(entry.rarity || 'Common');
      const bucketKey = rInfo.short || 'C';
      let bucket = rarityBuckets.get(bucketKey);
      if (!bucket) {
        bucket = {
          rarity: entry.rarity || rInfo.label,
          label: rInfo.label,
          short: rInfo.short,
          css: rInfo.css,
          tier: rInfo.tier,
          copies: 0,
          uniqueCount: 0,
          valueEur: 0,
        };
        rarityBuckets.set(bucketKey, bucket);
      }
      bucket.copies += qty;
      bucket.uniqueCount += 1;
      bucket.valueEur = Math.round((bucket.valueEur + val) * 100) / 100;
    }

    const byRarity = Array.from(rarityBuckets.values()).sort(
      (a, b) => b.tier - a.tier || b.copies - a.copies
    );

    const recentEntries = all.slice(0, 12);
    const topValuableEntries = [...all]
      .filter((e) => (e.unitPriceEur || 0) > 0)
      .sort((a, b) => (b.unitPriceEur || 0) - (a.unitPriceEur || 0))
      .slice(0, 12)
      .map((e) => ({
        ...e,
        totalValueEur: Math.round((e.unitPriceEur || 0) * e.quantity * 100) / 100,
      }));

    return {
      totalCopies,
      uniqueCards: uniqueCardIds.size,
      totalSetsStarted: setsStarted.size,
      estimatedValueEur: Math.round(estimatedValueEur * 100) / 100,
      byRarity,
      recentEntries,
      topValuableEntries,
    };
  },

  exportBackupJSON() {
    const payload = {
      app: "Alfredo's Collection — Yu-Gi-Oh! Vault",
      version: 1,
      exportedAt: new Date().toISOString(),
      updatedAt: localUpdatedAt || Date.now(),
      entries: Object.fromEntries(entriesMap),
    };
    return JSON.stringify(payload, null, 2);
  },

  async importBackupJSON(jsonString, { merge = true } = {}) {
    let parsed;
    try {
      parsed = typeof jsonString === 'string' ? JSON.parse(jsonString) : jsonString;
    } catch {
      throw new Error('File JSON non valido');
    }

    let rawList = [];
    if (Array.isArray(parsed)) {
      rawList = parsed.map((item) => [item?.key || null, item]);
    } else if (parsed && Array.isArray(parsed.entries)) {
      rawList = parsed.entries.map((item) => [item?.key || null, item]);
    } else if (parsed && parsed.entries && typeof parsed.entries === 'object') {
      rawList = Object.entries(parsed.entries);
    } else {
      throw new Error('Struttura backup JSON non riconosciuta');
    }

    if (!merge) {
      entriesMap.clear();
      deletedKeys = {};
    }

    let importedCount = 0;
    for (const [key, raw] of rawList) {
      const norm = normalizeEntry(raw, key);
      if (!norm) continue;
      if (merge && entriesMap.has(norm.key)) {
        const existing = entriesMap.get(norm.key);
        entriesMap.set(norm.key, {
          ...existing,
          ...norm,
          quantity: Math.max(existing.quantity, norm.quantity),
          updatedAt: Date.now(),
        });
      } else {
        entriesMap.set(norm.key, { ...norm, updatedAt: Date.now() });
      }
      delete deletedKeys[norm.key];
      importedCount += 1;
    }

    localUpdatedAt = Date.now();
    await persistAllToIdb();
    emitCollectionUpdated();
    scheduleServerSync(150);

    return {
      importedCount,
      totalEntries: entriesMap.size,
    };
  },

  exportCollectionCSV() {
    const headers = [
      'Card ID',
      'Nome',
      'Nome EN',
      'Espansione',
      'Codice Set',
      'Rarità',
      'Edizione',
      'Condizione',
      'Lingua',
      'Quantità',
      'Prezzo Unitario EUR',
      'Valore Totale EUR',
      'Note',
    ];

    const rows = [headers.map(csvEscape).join(',')];
    for (const entry of this.getAllEntries()) {
      const unit = Number(entry.unitPriceEur || 0);
      const total = unit * entry.quantity;
      rows.push(
        [
          entry.cardId,
          entry.name,
          entry.nameEn,
          entry.setName,
          entry.setCode,
          entry.rarity,
          entry.edition,
          entry.condition,
          entry.language,
          entry.quantity,
          unit.toFixed(2),
          total.toFixed(2),
          entry.notes,
        ]
          .map(csvEscape)
          .join(',')
      );
    }

    // UTF-8 BOM for Excel compatibility
    return `\uFEFF${rows.join('\r\n')}`;
  },

  async clearCollection() {
    const now = Date.now();
    for (const key of entriesMap.keys()) {
      deletedKeys[key] = now;
    }
    entriesMap.clear();
    localUpdatedAt = now;
    await persistAllToIdb();
    emitCollectionUpdated();
    await pushCollectionToServer();
  },
};
