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
const PROFILE_STORAGE_KEY = 'alfredo_ygo_profile_v1';

const DEFAULT_PROFILE = Object.freeze({
  ownerName: 'Alfredo',
  onboardingDone: false,
  collectionGoal: 'unique', // 'unique' | 'master' | 'playset'
  defaultLanguage: 'IT',
  defaultEdition: '1st',
  defaultCondition: 'NM',
  folders: [], // Array<{ setName, setCode, tcgDate, numOfCards, setImage, addedAt }>
  updatedAt: 0,
});

function normalizeFolder(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const setName = String(raw.setName || raw.set_name || '').trim();
  if (!setName) return null;
  return {
    setName,
    setCode: String(raw.setCode || raw.set_code || '').trim(),
    tcgDate: String(raw.tcgDate || raw.tcg_date || '').trim(),
    numOfCards: Number(raw.numOfCards ?? raw.num_of_cards ?? 0) || 0,
    setImage: String(raw.setImage || raw.set_image || '').trim(),
    addedAt: Number(raw.addedAt) || Date.now(),
  };
}

function normalizeProfile(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const seen = new Set();
  const folders = [];
  for (const item of Array.isArray(src.folders) ? src.folders : []) {
    const f = normalizeFolder(item);
    if (!f) continue;
    const key = f.setName.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    folders.push(f);
  }
  const goal = ['unique', 'master', 'playset'].includes(src.collectionGoal)
    ? src.collectionGoal
    : 'unique';
  return {
    ownerName: String(src.ownerName || 'Alfredo').trim() || 'Alfredo',
    onboardingDone: Boolean(src.onboardingDone),
    collectionGoal: goal,
    defaultLanguage: String(src.defaultLanguage || 'IT').trim() || 'IT',
    defaultEdition: String(src.defaultEdition || '1st').trim() || '1st',
    defaultCondition: String(src.defaultCondition || 'NM').trim() || 'NM',
    folders,
    updatedAt: Number(src.updatedAt) || 0,
  };
}

function loadProfileFromLocalStorage() {
  try {
    if (typeof localStorage === 'undefined') return normalizeProfile(DEFAULT_PROFILE);
    const raw = localStorage.getItem(PROFILE_STORAGE_KEY);
    if (!raw) return normalizeProfile(DEFAULT_PROFILE);
    return normalizeProfile(JSON.parse(raw));
  } catch {
    return normalizeProfile(DEFAULT_PROFILE);
  }
}

function saveProfileToLocalStorage(prof) {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(PROFILE_STORAGE_KEY, JSON.stringify(prof));
  } catch {
    // Ignore quota errors
  }
}

let profileState = loadProfileFromLocalStorage();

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
    mStore.put({
      id: 'alfredo_profile',
      ...profileState,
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
    mStore.put({
      id: 'alfredo_profile',
      ...profileState,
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

function emitFoldersUpdated() {
  vaultBus.emit(VAULT_EVENTS.FOLDERS_UPDATED, {
    profile: { ...profileState, folders: [...profileState.folders] },
    foldersCount: profileState.folders.length,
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
          const [storedEntries, syncMeta, storedProfile] = await Promise.all([
            idbGetAll(dbInstance, STORE_ENTRIES),
            idbGet(dbInstance, STORE_META, 'sync_state'),
            idbGet(dbInstance, STORE_META, 'alfredo_profile'),
          ]);

          if (storedProfile && (Number(storedProfile.updatedAt) || 0) >= (profileState.updatedAt || 0)) {
            profileState = normalizeProfile(storedProfile);
            saveProfileToLocalStorage(profileState);
          }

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
    condition = null,
    edition = null,
    language = null,
    notes = '',
  }) {
    if (!card) return null;
    const cardId = Number(card.id ?? card.cardId);
    if (!Number.isFinite(cardId) || cardId <= 0) return null;

    const effCondition = condition || profileState.defaultCondition || 'NM';
    const effEdition = edition || profileState.defaultEdition || '1st';
    const effLanguage = language || profileState.defaultLanguage || 'IT';

    const effectiveSetEntry = setEntry || card.setEntry || card.card_sets?.[0] || null;
    const setCode = effectiveSetEntry?.set_code || card.setCode || 'ANY';
    const rarity = effectiveSetEntry?.set_rarity || card.rarity || 'Common';

    const key = buildVariantKey({
      cardId,
      setCode,
      rarity,
      edition: effEdition,
      condition: effCondition,
      language: effLanguage,
    });
    const existing = entriesMap.get(key);
    const nextQty = Math.max(0, (existing?.quantity || 0) + Number(quantityDelta || 0));

    return this.setExactQuantity({
      card,
      setEntry: effectiveSetEntry,
      quantity: nextQty,
      condition: effCondition,
      edition: effEdition,
      language: effLanguage,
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
      version: 2,
      exportedAt: new Date().toISOString(),
      updatedAt: localUpdatedAt || Date.now(),
      profile: profileState,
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

    if (parsed && parsed.profile && typeof parsed.profile === 'object') {
      const incomingProf = normalizeProfile(parsed.profile);
      if (!merge) {
        profileState = { ...incomingProf, onboardingDone: true, updatedAt: Date.now() };
      } else {
        const mergedFolders = [...profileState.folders];
        const existingSet = new Set(mergedFolders.map((f) => f.setName.toLowerCase()));
        for (const f of incomingProf.folders) {
          if (!existingSet.has(f.setName.toLowerCase())) {
            existingSet.add(f.setName.toLowerCase());
            mergedFolders.push(f);
          }
        }
        profileState = {
          ...profileState,
          ...incomingProf,
          onboardingDone: true,
          folders: mergedFolders,
          updatedAt: Date.now(),
        };
      }
      saveProfileToLocalStorage(profileState);
      emitFoldersUpdated();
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

  // --- Alfredo's Profile & Set Folders ("Cartelle Set") API ---

  getProfile() {
    return {
      ...profileState,
      folders: profileState.folders.map((f) => ({ ...f })),
    };
  },

  isOnboardingDone() {
    return Boolean(profileState.onboardingDone);
  },

  getFolders() {
    return profileState.folders.map((f) => ({ ...f }));
  },

  hasFolder(setName) {
    const target = String(setName || '').trim().toLowerCase();
    if (!target) return false;
    return profileState.folders.some((f) => f.setName.toLowerCase() === target);
  },

  async updatePreferences(partial = {}) {
    profileState = normalizeProfile({
      ...profileState,
      ...partial,
      folders: partial.folders !== undefined ? partial.folders : profileState.folders,
      updatedAt: Date.now(),
    });
    saveProfileToLocalStorage(profileState);
    await persistAllToIdb();
    emitFoldersUpdated();
    return this.getProfile();
  },

  async completeOnboarding({
    ownerName = 'Alfredo',
    collectionGoal = 'unique',
    defaultLanguage = 'IT',
    defaultEdition = '1st',
    defaultCondition = 'NM',
    folders = [],
  } = {}) {
    profileState = normalizeProfile({
      ownerName,
      onboardingDone: true,
      collectionGoal,
      defaultLanguage,
      defaultEdition,
      defaultCondition,
      folders,
      updatedAt: Date.now(),
    });
    saveProfileToLocalStorage(profileState);
    await persistAllToIdb();
    emitFoldersUpdated();
    return this.getProfile();
  },

  async addFolder(setObj) {
    const norm = normalizeFolder(setObj);
    if (!norm) return false;
    if (this.hasFolder(norm.setName)) return false;
    profileState = normalizeProfile({
      ...profileState,
      onboardingDone: true,
      folders: [...profileState.folders, norm],
      updatedAt: Date.now(),
    });
    saveProfileToLocalStorage(profileState);
    await persistAllToIdb();
    emitFoldersUpdated();
    return true;
  },

  async removeFolder(setName) {
    const target = String(setName || '').trim().toLowerCase();
    if (!target) return false;
    const next = profileState.folders.filter((f) => f.setName.toLowerCase() !== target);
    if (next.length === profileState.folders.length) return false;
    profileState = normalizeProfile({
      ...profileState,
      folders: next,
      updatedAt: Date.now(),
    });
    saveProfileToLocalStorage(profileState);
    await persistAllToIdb();
    emitFoldersUpdated();
    return true;
  },

  /**
   * 2-Second Folder Check Engine!
   * Given any card object, instantly checks ALL of Alfredo's active Set Folders
   * to tell whether the card belongs to any of his folders and whether he ALREADY HAS IT or IS MISSING IT!
   */
  getCardFolderStatus(card) {
    const cardId = Number(card?.id ?? card?.cardId ?? 0);
    const totalOwnedAnywhere = cardId > 0 ? this.getCardTotalQty(cardId) : 0;
    const folders = profileState.folders;
    const goal = profileState.collectionGoal || 'unique';

    if (!card || folders.length === 0) {
      return {
        totalOwnedAnywhere,
        inFolders: [],
        missingFoldersCount: 0,
        ownedFoldersCount: 0,
      };
    }

    const cardSets = Array.isArray(card.card_sets)
      ? card.card_sets
      : (card.setEntry ? [card.setEntry] : []);

    const inFolders = [];
    let missingFoldersCount = 0;
    let ownedFoldersCount = 0;

    for (const folder of folders) {
      const printsInFolder = cardSets.filter((s) => sameSetName(s.set_name, folder.setName));
      // Also check if user already recorded this card under this folder even if card.card_sets wasn't hydrated
      const ownedQty = cardId > 0 ? this.getSetCardQty(folder.setName, cardId) : 0;

      if (printsInFolder.length === 0 && ownedQty === 0) continue;

      const primaryPrint = printsInFolder[0] || {
        set_name: folder.setName,
        set_code: folder.setCode || '',
        set_rarity: 'Common',
        set_price: '0',
      };

      const targetQty = goal === 'playset'
        ? 3
        : (goal === 'master' ? Math.max(1, printsInFolder.length) : 1);

      const isMissing = ownedQty === 0;
      if (isMissing) missingFoldersCount++;
      else ownedFoldersCount++;

      inFolders.push({
        setName: folder.setName,
        setCode: folder.setCode || '',
        cardSetCode: primaryPrint.set_code || folder.setCode || '',
        printsInFolder,
        primaryPrint,
        ownedQty,
        targetQty,
        isMissing,
        isComplete: ownedQty >= targetQty,
      });
    }

    return {
      totalOwnedAnywhere,
      inFolders,
      missingFoldersCount,
      ownedFoldersCount,
    };
  },

  /**
   * Returns sets inferred from cards Alfredo ALREADY has in local storage
   * so the onboarding interview preserves & pre-selects them without ever losing data!
   */
  getExistingCardSetSummaries() {
    const map = new Map();
    for (const entry of entriesMap.values()) {
      const name = String(entry.setName || '').trim();
      if (!name) continue;
      const key = name.toLowerCase();
      if (!map.has(key)) {
        const prefix = String(entry.setCode || '').split('-')[0] || '';
        map.set(key, { setName: name, setCode: prefix, count: 0 });
      }
      map.get(key).count += Number(entry.quantity || 0);
    }
    return Array.from(map.values()).sort((a, b) => b.count - a.count);
  },

  /**
   * Cloud Sync Snapshot & Bidirectional Timestamp Merge (Phone <-> PC)
   * Merges both cards (entries + deleted tombstones) AND Alfredo's folders/profile
   * without ever losing newer edits from either device!
   */
  getCloudSnapshot() {
    return {
      version: 2,
      updatedAt: Math.max(localUpdatedAt || 0, profileState.updatedAt || 0, Date.now()),
      profile: this.getProfile(),
      entries: Object.fromEntries(entriesMap),
      deletedKeys: { ...deletedKeys },
    };
  },

  async mergeCloudSnapshot(remotePayload) {
    if (!remotePayload || typeof remotePayload !== 'object') {
      return { localChanged: false, shouldPushBack: entriesMap.size > 0 || profileState.folders.length > 0 };
    }

    const remoteEntriesObj =
      remotePayload.entries && typeof remotePayload.entries === 'object' ? remotePayload.entries : {};
    const remoteDeleted =
      remotePayload.deletedKeys && typeof remotePayload.deletedKeys === 'object'
        ? remotePayload.deletedKeys
        : {};

    let localChanged = false;
    let shouldPushBack = false;

    // 1. Merge entries with timestamp + tombstone resolution
    for (const [key, raw] of Object.entries(remoteEntriesObj)) {
      const norm = normalizeEntry(raw, key);
      if (!norm) continue;
      const localEntry = entriesMap.get(norm.key);
      const localDelAt = Number(deletedKeys[norm.key] || 0);

      if (!localEntry) {
        if (localDelAt > norm.updatedAt) {
          shouldPushBack = true;
        } else {
          entriesMap.set(norm.key, norm);
          delete deletedKeys[norm.key];
          localChanged = true;
        }
      } else if (norm.updatedAt > localEntry.updatedAt) {
        entriesMap.set(norm.key, norm);
        localChanged = true;
      } else if (localEntry.updatedAt > norm.updatedAt) {
        shouldPushBack = true;
      }
    }

    // 2. Apply remote tombstones newer than local entries, and mark local-only entries to push back
    for (const [key, localEntry] of Array.from(entriesMap.entries())) {
      const remoteDelAt = Number(remoteDeleted[key] || 0);
      if (remoteDelAt > localEntry.updatedAt) {
        entriesMap.delete(key);
        deletedKeys[key] = remoteDelAt;
        localChanged = true;
      } else if (!Object.prototype.hasOwnProperty.call(remoteEntriesObj, key)) {
        shouldPushBack = true;
      }
    }

    // 3. Merge Alfredo's profile & Set Folders (union folders + keep newest preferences)
    if (remotePayload.profile && typeof remotePayload.profile === 'object') {
      const remoteProf = normalizeProfile(remotePayload.profile);
      const localFoldersByKey = new Map(profileState.folders.map((f) => [f.setName.toLowerCase(), f]));
      let foldersChanged = false;

      for (const rf of remoteProf.folders) {
        const k = rf.setName.toLowerCase();
        if (!localFoldersByKey.has(k)) {
          localFoldersByKey.set(k, rf);
          foldersChanged = true;
        }
      }
      if (remoteProf.folders.length < localFoldersByKey.size) {
        shouldPushBack = true;
      }

      const remoteNewer = (remoteProf.updatedAt || 0) > (profileState.updatedAt || 0);
      if (remoteNewer || foldersChanged || (remoteProf.onboardingDone && !profileState.onboardingDone)) {
        const base = remoteNewer ? remoteProf : profileState;
        profileState = normalizeProfile({
          ...base,
          onboardingDone: Boolean(profileState.onboardingDone || remoteProf.onboardingDone),
          folders: Array.from(localFoldersByKey.values()),
          updatedAt: Math.max(profileState.updatedAt || 0, remoteProf.updatedAt || 0, Date.now()),
        });
        saveProfileToLocalStorage(profileState);
        localChanged = true;
        emitFoldersUpdated();
      } else if ((profileState.updatedAt || 0) > (remoteProf.updatedAt || 0)) {
        shouldPushBack = true;
      }
    } else if (profileState.folders.length > 0 || profileState.onboardingDone) {
      shouldPushBack = true;
    }

    if (localChanged) {
      localUpdatedAt = Math.max(localUpdatedAt, Number(remotePayload.updatedAt) || Date.now());
      await persistAllToIdb();
      emitCollectionUpdated();
    }

    return { localChanged, shouldPushBack };
  },

  /**
   * Completely resets the Vault (clears cards + folders + onboardingDone = false)
   * and triggers the Welcome Interview for Alfredo!
   */
  async resetVaultForAlfredo() {
    const now = Date.now();
    for (const key of entriesMap.keys()) {
      deletedKeys[key] = now;
    }
    entriesMap.clear();
    localUpdatedAt = now;
    profileState = normalizeProfile({
      ...DEFAULT_PROFILE,
      onboardingDone: false,
      folders: [],
      updatedAt: now,
    });
    saveProfileToLocalStorage(profileState);
    await persistAllToIdb();
    emitCollectionUpdated();
    emitFoldersUpdated();
    await pushCollectionToServer();
    vaultBus.emit(VAULT_EVENTS.START_ONBOARDING, { isReset: true });
  },
};
