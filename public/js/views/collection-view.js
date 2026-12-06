/**
 * Collection View — Dashboard Valore, Esplora Collezione / Scambi, Guida iOS PWA & Backup
 * Modulo ES browser zero-dipendenze per Alfredo's Collection PWA.
 */

import { api } from '../api.js';
import { store } from '../store.js';
import { cloudSync } from '../sync-cloud.js';
import {
  VAULT_EVENTS,
  vaultBus,
  showToast,
  openCardModal,
  navigateTo,
  normalizeSetCode,
  getRarityInfo,
  CONDITIONS,
  EDITIONS,
  LANGUAGES,
  formatEur,
  getCardImageUrl,
  getDirectCardImageUrl,
  escapeHtml,
} from '../contracts.js';

const PAGE_SIZE = 60;

const state = {
  rootEl: null,
  initialized: false,

  // Filters
  query: '',
  language: 'all',
  condition: 'all',
  rarity: 'all',
  firstEdOnly: false,
  duplicatesOnly: false,
  sortBy: 'value_desc', // 'value_desc' | 'recent' | 'qty_desc' | 'name_asc'
  displayLimit: PAGE_SIZE,

  // Modals
  importModal: {
    open: false,
    fileName: '',
    jsonText: '',
    detectedCount: null,
    merge: true,
    busy: false,
  },
  clearConfirmOpen: false,
  openingCardId: null,

  // Cloud Sync UI state
  cloud: {
    authMode: 'signin', // 'signin' | 'signup'
    email: '',
    password: '',
    busy: false,
    error: '',
    notice: '',
    cfgUrl: '',
    cfgAnonKey: '',
  },
};

let unsubscribers = [];
const cardLookupCache = new Map();

function injectScopedStyles() {
  if (document.getElementById('vault-collection-styles')) return;
  const style = document.createElement('style');
  style.id = 'vault-collection-styles';
  style.textContent = `
    .col-shell {
      display: flex;
      flex-direction: column;
      gap: 16px;
      padding-bottom: 28px;
    }

    .col-header {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
    }

    .col-title {
      margin: 0;
      font-size: 1.3rem;
      font-weight: 800;
      letter-spacing: -0.02em;
      color: var(--text-primary, #f5f7fb);
    }

    .col-subtitle {
      margin: 2px 0 0;
      font-size: 0.85rem;
      color: var(--text-secondary, #a2acc2);
    }

    /* Stats Grid */
    .col-stats-grid {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 10px;
    }

    @media (max-width: 720px) {
      .col-stats-grid {
        grid-template-columns: repeat(2, minmax(0, 1fr));
      }
    }

    .col-stat-card {
      display: flex;
      flex-direction: column;
      gap: 4px;
      padding: 14px;
      border-radius: var(--radius-md, 14px);
    }

    .col-stat-label {
      font-size: 0.74rem;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: var(--text-muted, #8792ac);
      font-weight: 700;
    }

    .col-stat-value {
      font-size: 1.38rem;
      font-weight: 800;
      color: var(--text-primary, #f5f7fb);
      line-height: 1.15;
    }

    .col-stat-value.is-gold {
      color: var(--gold-bright, #f4d774);
    }

    .col-stat-value.is-emerald {
      color: var(--emerald, #34d399);
    }

    .col-stat-sub {
      font-size: 0.74rem;
      color: var(--text-secondary, #a2acc2);
    }

    /* Rarity Breakdown */
    .col-section-title {
      margin: 0 0 10px;
      font-size: 1rem;
      font-weight: 800;
      color: var(--text-primary, #f5f7fb);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
    }

    .col-rarity-list {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }

    .col-rarity-row {
      display: grid;
      grid-template-columns: minmax(110px, 165px) 1fr auto;
      align-items: center;
      gap: 10px;
      padding: 7px 10px;
      border-radius: var(--radius-sm, 10px);
      background: rgba(255, 255, 255, 0.03);
      border: 1px solid transparent;
      cursor: pointer;
      transition: border-color 0.14s ease, background 0.14s ease;
      text-align: left;
      width: 100%;
      color: inherit;
      font: inherit;
    }

    .col-rarity-row:hover {
      background: rgba(255, 255, 255, 0.06);
      border-color: var(--border-subtle, rgba(255, 255, 255, 0.12));
    }

    .col-rarity-row.is-active {
      border-color: var(--gold, #d4af37);
      background: rgba(212, 175, 55, 0.12);
    }

    .col-rarity-name {
      display: flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
      font-size: 0.8rem;
      font-weight: 600;
      color: var(--text-primary, #f5f7fb);
    }

    .col-rarity-name span:last-child {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .col-rarity-count {
      font-size: 0.78rem;
      font-weight: 700;
      color: var(--text-secondary, #a2acc2);
      white-space: nowrap;
      text-align: right;
    }

    /* Filters */
    .col-filters-bar {
      display: flex;
      flex-direction: column;
      gap: 10px;
    }

    .col-search-row {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      align-items: center;
    }

    .col-search-row .search-bar-wrap {
      flex: 1 1 220px;
      position: relative;
      display: flex;
      align-items: center;
    }

    .col-search-input {
      width: 100%;
      padding-right: 34px;
    }

    .col-clear-btn {
      position: absolute;
      right: 6px;
      top: 50%;
      transform: translateY(-50%);
      width: 26px;
      height: 26px;
      border-radius: 999px;
      border: 0;
      background: rgba(255, 255, 255, 0.08);
      color: var(--text-secondary, #a2acc2);
      cursor: pointer;
    }

    .col-selects-grid {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 8px;
    }

    @media (max-width: 680px) {
      .col-selects-grid {
        grid-template-columns: repeat(2, minmax(0, 1fr));
      }
    }

    .col-selects-grid .select {
      width: 100%;
    }

    .col-summary-strip {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
      font-size: 0.82rem;
      color: var(--text-secondary, #a2acc2);
      padding: 2px 2px;
    }

    /* Owned Entries List */
    .col-entries-list {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(310px, 1fr));
      gap: 10px;
    }

    @media (max-width: 600px) {
      .col-entries-list {
        grid-template-columns: 1fr;
      }
    }

    .col-entry-card {
      display: flex;
      gap: 11px;
      padding: 10px;
      border-radius: var(--radius-md, 14px);
      background: var(--bg-card, #141926);
      border: 1px solid var(--border-subtle, rgba(255, 255, 255, 0.09));
      transition: border-color 0.15s ease, transform 0.14s ease;
    }

    .col-entry-card:hover {
      border-color: var(--border-gold, rgba(212, 175, 55, 0.4));
    }

    .col-entry-thumb {
      width: 62px;
      aspect-ratio: 59 / 86;
      border-radius: 6px;
      overflow: hidden;
      flex-shrink: 0;
      background: rgba(0, 0, 0, 0.35);
      cursor: pointer;
    }

    .col-entry-thumb img {
      width: 100%;
      height: 100%;
      object-fit: cover;
      display: block;
    }

    .col-entry-main {
      flex: 1;
      min-width: 0;
      display: flex;
      flex-direction: column;
      gap: 5px;
    }

    .col-entry-title-row {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 6px;
    }

    .col-entry-name {
      font-size: 0.92rem;
      font-weight: 700;
      color: var(--text-primary, #f5f7fb);
      line-height: 1.22;
      cursor: pointer;
      display: -webkit-box;
      -webkit-line-clamp: 2;
      -webkit-box-orient: vertical;
      overflow: hidden;
    }

    .col-entry-name:hover {
      color: var(--gold-bright, #f4d774);
    }

    .col-entry-total-val {
      font-size: 0.85rem;
      font-weight: 800;
      color: var(--gold-bright, #f4d774);
      white-space: nowrap;
    }

    .col-entry-set-link {
      background: none;
      border: 0;
      padding: 0;
      color: var(--text-secondary, #a2acc2);
      font: inherit;
      font-size: 0.76rem;
      text-align: left;
      cursor: pointer;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      max-width: 100%;
    }

    .col-entry-set-link:hover {
      color: var(--gold-bright, #f4d774);
      text-decoration: underline;
    }

    .col-entry-tags {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 4px;
    }

    .col-meta-tag {
      display: inline-flex;
      align-items: center;
      padding: 2px 6px;
      border-radius: 5px;
      font-size: 0.69rem;
      font-weight: 700;
      background: rgba(255, 255, 255, 0.06);
      color: var(--text-secondary, #b5bfd4);
      border: 1px solid rgba(255, 255, 255, 0.08);
    }

    .col-meta-tag.is-trade {
      background: rgba(52, 211, 153, 0.14);
      color: var(--emerald, #34d399);
      border-color: rgba(52, 211, 153, 0.32);
    }

    .col-entry-bottom {
      margin-top: auto;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding-top: 2px;
    }

    .col-unit-price {
      font-size: 0.73rem;
      color: var(--text-muted, #7f8aa3);
    }

    /* iOS PWA Guide */
    .col-pwa-installed {
      display: flex;
      align-items: center;
      gap: 12px;
      padding: 14px;
      border-radius: var(--radius-md, 14px);
      background: linear-gradient(135deg, rgba(16, 185, 129, 0.14), rgba(20, 25, 38, 0.9));
      border: 1px solid rgba(52, 211, 153, 0.36);
    }

    .col-pwa-steps {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 10px;
      margin-top: 10px;
    }

    @media (max-width: 720px) {
      .col-pwa-steps {
        grid-template-columns: 1fr;
      }
    }

    .col-pwa-step {
      display: flex;
      gap: 10px;
      align-items: flex-start;
      padding: 12px;
      border-radius: var(--radius-sm, 10px);
      background: var(--bg-elevated, rgba(255, 255, 255, 0.04));
      border: 1px solid var(--border-subtle, rgba(255, 255, 255, 0.08));
    }

    .col-pwa-num {
      width: 28px;
      height: 28px;
      border-radius: 50%;
      background: linear-gradient(135deg, var(--gold-bright, #f4d774), var(--gold, #c99b2c));
      color: #141208;
      font-weight: 800;
      font-size: 0.85rem;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
    }

    .col-pwa-icon-chip {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      padding: 1px 6px;
      border-radius: 5px;
      background: rgba(255, 255, 255, 0.12);
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-weight: 800;
      color: var(--gold-bright, #f4d774);
      font-size: 0.78rem;
    }

    /* Backup Buttons */
    .col-backup-actions {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 10px;
      margin-top: 10px;
    }

    @media (max-width: 680px) {
      .col-backup-actions {
        grid-template-columns: 1fr;
      }
    }

    .col-backup-card {
      display: flex;
      flex-direction: column;
      gap: 8px;
      padding: 12px;
      border-radius: var(--radius-sm, 10px);
      background: var(--bg-elevated, rgba(255, 255, 255, 0.04));
      border: 1px solid var(--border-subtle, rgba(255, 255, 255, 0.08));
    }

    .col-backup-card h4 {
      margin: 0;
      font-size: 0.9rem;
      color: var(--text-primary, #f5f7fb);
    }

    .col-backup-card p {
      margin: 0;
      font-size: 0.78rem;
      color: var(--text-secondary, #a2acc2);
      flex: 1;
    }

    .col-danger-zone {
      margin-top: 14px;
      padding-top: 12px;
      border-top: 1px solid var(--border-subtle, rgba(255, 255, 255, 0.08));
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      flex-wrap: wrap;
    }

    .col-prefs-row {
      margin-top: 14px;
      padding-top: 12px;
      border-top: 1px solid var(--border-subtle, rgba(255, 255, 255, 0.08));
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      flex-wrap: wrap;
    }

    .col-prefs-actions {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      align-items: center;
    }

    .col-radio-card {
      display: flex;
      gap: 10px;
      align-items: flex-start;
      padding: 10px 12px;
      border-radius: var(--radius-sm, 10px);
      border: 1px solid var(--border-subtle, rgba(255, 255, 255, 0.12));
      background: rgba(255, 255, 255, 0.03);
      cursor: pointer;
    }

    .col-radio-card.is-selected {
      border-color: var(--gold, #d4af37);
      background: rgba(212, 175, 55, 0.1);
    }
  `;
  document.head.appendChild(style);
}

/* ---------------- Entry Field Normalizers ---------------- */

function normalizeEntry(raw, idx = 0) {
  const cardId = raw?.cardId ?? raw?.card_id ?? raw?.id ?? '';
  const quantity = Math.max(0, Number(raw?.quantity ?? raw?.qty ?? 0) || 0);
  const unitPriceEur =
    Number(
      raw?.unitPriceEur ??
        raw?.priceEur ??
        raw?.cardmarketPrice ??
        raw?.price ??
        raw?.setPrice ??
        0
    ) || 0;
  const updatedAtRaw = raw?.updatedAt ?? raw?.updated_at ?? raw?.addedAt ?? raw?.createdAt ?? 0;
  const updatedAtMs =
    typeof updatedAtRaw === 'number'
      ? updatedAtRaw
      : updatedAtRaw
      ? Date.parse(String(updatedAtRaw)) || 0
      : 0;

  return {
    raw,
    rowKey: String(
      raw?.key ??
        raw?.id ??
        `${cardId}|${raw?.setCode ?? raw?.set_code ?? ''}|${raw?.rarity ?? raw?.set_rarity ?? ''}|${
          raw?.condition ?? 'NM'
        }|${raw?.edition ?? '1st'}|${raw?.language ?? 'IT'}|${idx}`
    ),
    cardId: String(cardId),
    cardName: String(raw?.cardName ?? raw?.name_it ?? raw?.name ?? raw?.card_name ?? 'Carta'),
    cardNameEn: String(raw?.cardNameEn ?? raw?.name_en ?? raw?.name ?? raw?.cardName ?? ''),
    setName: String(raw?.setName ?? raw?.set_name ?? ''),
    setCode: String(raw?.setCode ?? raw?.set_code ?? ''),
    rarity: String(raw?.rarity ?? raw?.set_rarity ?? raw?.setRarity ?? 'Common'),
    condition: String(raw?.condition ?? 'NM'),
    edition: String(raw?.edition ?? '1st'),
    language: String(raw?.language ?? 'IT'),
    notes: String(raw?.notes ?? ''),
    quantity,
    unitPriceEur,
    totalValueEur: Number((unitPriceEur * quantity).toFixed(2)),
    updatedAtMs,
    cardType: String(raw?.cardType ?? raw?.type ?? ''),
  };
}

function getNormalizedEntries() {
  const rawList = store.getAllEntries?.() || [];
  return rawList
    .map((item, idx) => normalizeEntry(item, idx))
    .filter((entry) => entry.quantity > 0);
}

function computeStatsAndBreakdown(entries) {
  const rawStats = store.getPortfolioStats?.() || {};

  let calcTotalCopies = 0;
  const uniqueIds = new Set();
  const setsStarted = new Set();
  let calcValue = 0;
  const rarityMap = new Map();

  for (const e of entries) {
    calcTotalCopies += e.quantity;
    if (e.cardId) uniqueIds.add(e.cardId);
    if (e.setName) setsStarted.add(e.setName);
    calcValue += e.totalValueEur;

    const r = e.rarity || 'Common';
    const cur = rarityMap.get(r) || { rarity: r, copies: 0, valueEur: 0 };
    cur.copies += e.quantity;
    cur.valueEur += e.totalValueEur;
    rarityMap.set(r, cur);
  }

  const totalCopies = Number(rawStats.totalCopies) || calcTotalCopies;
  const uniqueCards = Number(rawStats.uniqueCards) || uniqueIds.size;
  const totalSetsStarted = Number(rawStats.totalSetsStarted) || setsStarted.size;
  const estimatedValueEur =
    Number.isFinite(Number(rawStats.estimatedValueEur)) && Number(rawStats.estimatedValueEur) > 0
      ? Number(rawStats.estimatedValueEur)
      : calcValue;

  // Build rarity breakdown array from entries (or fallback to rawStats.byRarity)
  let breakdown = Array.from(rarityMap.values());
  if (breakdown.length === 0 && rawStats.byRarity) {
    if (Array.isArray(rawStats.byRarity)) {
      breakdown = rawStats.byRarity.map((item) => ({
        rarity: String(item.rarity ?? item.label ?? 'Common'),
        copies: Number(item.copies ?? item.count ?? item.qty ?? 0) || 0,
        valueEur: Number(item.valueEur ?? item.value ?? 0) || 0,
      }));
    } else if (typeof rawStats.byRarity === 'object') {
      breakdown = Object.entries(rawStats.byRarity).map(([rarity, val]) => ({
        rarity,
        copies: typeof val === 'number' ? val : Number(val?.copies ?? val?.count ?? 0) || 0,
        valueEur: typeof val === 'object' ? Number(val?.valueEur ?? val?.value ?? 0) || 0 : 0,
      }));
    }
  }

  breakdown = breakdown
    .filter((b) => b.copies > 0)
    .map((b) => ({ ...b, info: getRarityInfo(b.rarity) }))
    .sort((a, b) => b.info.tier - a.info.tier || b.copies - a.copies);

  return {
    totalCopies,
    uniqueCards,
    totalSetsStarted,
    estimatedValueEur,
    breakdown,
  };
}

function getLanguageFlag(code) {
  const found = LANGUAGES.find((l) => l.code === code);
  return found ? found.flag : '🌐';
}

function getEditionLabel(code) {
  const found = EDITIONS.find((e) => e.code === code);
  return found ? found.label : code;
}

function isFirstEdition(editionCode) {
  const s = String(editionCode || '').toLowerCase();
  return s === '1st' || s.includes('1st') || s.includes('1ª') || s.includes('first');
}

function isIosStandalone() {
  try {
    return Boolean(
      window.navigator?.standalone === true ||
        window.matchMedia?.('(display-mode: standalone)').matches
    );
  } catch {
    return false;
  }
}

/* ---------------- Filtering & Sorting ---------------- */

function getFilteredSortedEntries(entries) {
  const qRaw = state.query.trim();
  const qLower = qRaw.toLowerCase();
  const qNorm = qRaw ? normalizeSetCode(qRaw) : null;

  let list = entries;

  if (qRaw) {
    list = list.filter((e) => {
      if (
        e.cardName.toLowerCase().includes(qLower) ||
        e.cardNameEn.toLowerCase().includes(qLower) ||
        e.setName.toLowerCase().includes(qLower) ||
        e.setCode.toLowerCase().includes(qLower) ||
        e.cardId.includes(qLower) ||
        e.notes.toLowerCase().includes(qLower)
      ) {
        return true;
      }
      if (qNorm && e.setCode) {
        const eNorm = normalizeSetCode(e.setCode);
        if (
          eNorm &&
          (eNorm.canonical === qNorm.canonical ||
            eNorm.prefix === qNorm.prefix ||
            eNorm.mappedPrefix === qNorm.mappedPrefix)
        ) {
          return true;
        }
      }
      return false;
    });
  }

  if (state.language !== 'all') {
    list = list.filter((e) => e.language === state.language);
  }

  if (state.condition !== 'all') {
    list = list.filter((e) => e.condition === state.condition);
  }

  if (state.rarity !== 'all') {
    list = list.filter((e) => e.rarity === state.rarity);
  }

  if (state.firstEdOnly) {
    list = list.filter((e) => isFirstEdition(e.edition));
  }

  if (state.duplicatesOnly) {
    list = list.filter((e) => e.quantity >= 2);
  }

  const sorted = [...list];
  sorted.sort((a, b) => {
    switch (state.sortBy) {
      case 'recent':
        return b.updatedAtMs - a.updatedAtMs || b.totalValueEur - a.totalValueEur;
      case 'qty_desc':
        return b.quantity - a.quantity || b.totalValueEur - a.totalValueEur;
      case 'name_asc':
        return a.cardName.localeCompare(b.cardName, 'it');
      case 'value_desc':
      default:
        return (
          b.totalValueEur - a.totalValueEur ||
          b.unitPriceEur - a.unitPriceEur ||
          a.cardName.localeCompare(b.cardName, 'it')
        );
    }
  });

  return sorted;
}

function hasActiveFilters() {
  return Boolean(
    state.query.trim() ||
      state.language !== 'all' ||
      state.condition !== 'all' ||
      state.rarity !== 'all' ||
      state.firstEdOnly ||
      state.duplicatesOnly
  );
}

/* ---------------- Rendering ---------------- */

function renderView(preserveScroll = false) {
  if (!state.rootEl) return;
  const savedScrollY = preserveScroll ? window.scrollY || 0 : null;

  const entries = getNormalizedEntries();
  const stats = computeStatsAndBreakdown(entries);
  const filtered = getFilteredSortedEntries(entries);
  const visible = filtered.slice(0, state.displayLimit);
  const remaining = Math.max(0, filtered.length - visible.length);

  const duplicateEntriesCount = entries.filter((e) => e.quantity >= 2).length;
  const tradableExtraCopies = entries.reduce(
    (sum, e) => sum + (e.quantity >= 2 ? e.quantity - 1 : 0),
    0
  );
  const filteredValueEur = filtered.reduce((sum, e) => sum + e.totalValueEur, 0);
  const filteredCopies = filtered.reduce((sum, e) => sum + e.quantity, 0);
  const maxRarityCopies = stats.breakdown.reduce((m, b) => Math.max(m, b.copies), 1);
  const standalone = isIosStandalone();

  state.rootEl.innerHTML = `
    <div class="col-shell">
      <div class="col-header">
        <div>
          <h2 class="col-title">Il Mio Vault &amp; Backup</h2>
          <p class="col-subtitle">
            Valore stimato Cardmarket, binder scambi, installazione iPhone e backup dati.
          </p>
        </div>
      </div>

      <!-- 1. KPI Dashboard -->
      <section class="col-stats-grid" aria-label="Statistiche collezione">
        <div class="stat-card col-stat-card">
          <span class="col-stat-label">Carte Fisiche</span>
          <span class="col-stat-value">${stats.totalCopies.toLocaleString('it-IT')}</span>
          <span class="col-stat-sub">${tradableExtraCopies} doppie scambiabili</span>
        </div>

        <div class="stat-card col-stat-card">
          <span class="col-stat-label">Carte Uniche</span>
          <span class="col-stat-value">${stats.uniqueCards.toLocaleString('it-IT')}</span>
          <span class="col-stat-sub">Passcode differenti</span>
        </div>

        <div
          class="stat-card col-stat-card"
          data-action="go-expansions"
          style="cursor:pointer;"
          title="Vai alle Espansioni"
        >
          <span class="col-stat-label">Espansioni Iniziate</span>
          <span class="col-stat-value is-gold">${stats.totalSetsStarted.toLocaleString('it-IT')}</span>
          <span class="col-stat-sub">Tocca per aprire →</span>
        </div>

        <div class="stat-card col-stat-card">
          <span class="col-stat-label">Valore Stimato</span>
          <span class="col-stat-value is-emerald">${escapeHtml(formatEur(stats.estimatedValueEur))}</span>
          <span class="col-stat-sub">Stima Cardmarket</span>
        </div>
      </section>

      <!-- 2. Rarity Breakdown -->
      ${
        stats.breakdown.length > 0
          ? `<section class="panel" style="padding:14px;">
               <div class="col-section-title">
                 <span>✨ Distribuzione per Rarità</span>
                 ${
                   state.rarity !== 'all'
                     ? `<button type="button" class="btn btn-ghost btn-sm" data-action="clear-rarity-filter">
                          Mostra tutte le rarità
                        </button>`
                     : `<span style="font-size:0.75rem;font-weight:500;color:var(--text-muted,#7f8aa3);">Tocca una rarità per filtrare</span>`
                 }
               </div>
               <div class="col-rarity-list">
                 ${stats.breakdown
                   .slice(0, 12)
                   .map((b) => {
                     const pct = Math.max(4, Math.round((b.copies / maxRarityCopies) * 100));
                     const isActive = state.rarity === b.rarity;
                     return `
                       <button
                         type="button"
                         class="col-rarity-row ${isActive ? 'is-active' : ''}"
                         data-filter-rarity="${escapeHtml(b.rarity)}"
                       >
                         <span class="col-rarity-name">
                           <span class="rarity-badge ${escapeHtml(b.info.css)}">${escapeHtml(b.info.short)}</span>
                           <span title="${escapeHtml(b.rarity)}">${escapeHtml(b.rarity)}</span>
                         </span>
                         <div class="progress-track">
                           <div class="progress-fill" style="width:${pct}%"></div>
                         </div>
                         <span class="col-rarity-count">
                           ${b.copies}x${b.valueEur > 0 ? ` · ${escapeHtml(formatEur(b.valueEur))}` : ''}
                         </span>
                       </button>
                     `;
                   })
                   .join('')}
               </div>
             </section>`
          : ''
      }

      <!-- 3. Explore My Collection / Trade Binder -->
      <section class="panel" style="padding:14px;">
        <div class="col-section-title">
          <span>🗂️ Esplora la Mia Collezione</span>
          ${
            hasActiveFilters()
              ? `<button type="button" class="btn btn-ghost btn-sm" data-action="reset-filters">Azzera filtri</button>`
              : ''
          }
        </div>

        <div class="col-filters-bar">
          <div class="col-search-row">
            <div class="search-bar-wrap">
              <input
                type="search"
                class="input col-search-input"
                id="col-search-input"
                placeholder="Cerca per nome, codice set (es. RA01-IT008) o note..."
                value="${escapeHtml(state.query)}"
                autocomplete="off"
                spellcheck="false"
              />
              ${
                state.query
                  ? `<button type="button" class="col-clear-btn" data-action="clear-search" aria-label="Cancella">✕</button>`
                  : ''
              }
            </div>
          </div>

          <div class="pill-group" role="group" aria-label="Filtri rapidi collezione">
            <button
              type="button"
              class="pill ${!state.duplicatesOnly && !state.firstEdOnly ? 'active' : ''}"
              data-action="quick-all"
            >
              Tutte (${entries.length})
            </button>
            <button
              type="button"
              class="pill ${state.duplicatesOnly ? 'active' : ''}"
              data-action="toggle-duplicates"
            >
              🔄 Solo Doppie / Scambi (${duplicateEntriesCount})
            </button>
            <button
              type="button"
              class="pill ${state.firstEdOnly ? 'active' : ''}"
              data-action="toggle-first-ed"
            >
              ★ Solo 1ª Edizione
            </button>
          </div>

          <div class="col-selects-grid">
            <select class="select" id="col-filter-lang" aria-label="Filtra per lingua">
              <option value="all" ${state.language === 'all' ? 'selected' : ''}>Lingua: Tutte</option>
              ${LANGUAGES.map(
                (l) =>
                  `<option value="${escapeHtml(l.code)}" ${state.language === l.code ? 'selected' : ''}>${escapeHtml(l.label)}</option>`
              ).join('')}
            </select>

            <select class="select" id="col-filter-cond" aria-label="Filtra per condizione">
              <option value="all" ${state.condition === 'all' ? 'selected' : ''}>Condizione: Tutte</option>
              ${CONDITIONS.map(
                (c) =>
                  `<option value="${escapeHtml(c.code)}" ${state.condition === c.code ? 'selected' : ''}>${escapeHtml(c.label)}</option>`
              ).join('')}
            </select>

            <select class="select" id="col-filter-rarity" aria-label="Filtra per rarità">
              <option value="all" ${state.rarity === 'all' ? 'selected' : ''}>Rarità: Tutte</option>
              ${stats.breakdown
                .map(
                  (b) =>
                    `<option value="${escapeHtml(b.rarity)}" ${state.rarity === b.rarity ? 'selected' : ''}>${escapeHtml(b.rarity)} (${b.copies})</option>`
                )
                .join('')}
            </select>

            <select class="select" id="col-sort-by" aria-label="Ordina collezione">
              <option value="value_desc" ${state.sortBy === 'value_desc' ? 'selected' : ''}>Valore € ↓</option>
              <option value="recent" ${state.sortBy === 'recent' ? 'selected' : ''}>Aggiunte di recente</option>
              <option value="qty_desc" ${state.sortBy === 'qty_desc' ? 'selected' : ''}>Quantità ↓</option>
              <option value="name_asc" ${state.sortBy === 'name_asc' ? 'selected' : ''}>Nome A–Z</option>
            </select>
          </div>

          <div class="col-summary-strip">
            <span>
              Mostrando <strong>${filtered.length}</strong> ${filtered.length === 1 ? 'voce' : 'voci'} (${filteredCopies} copie)
            </span>
            <span>
              Subtotale: <strong style="color:var(--emerald,#34d399);">${escapeHtml(formatEur(filteredValueEur))}</strong>
            </span>
          </div>
        </div>

        <div style="margin-top:10px;">
          ${
            entries.length === 0
              ? `<div class="empty-state">
                   <h3>La tua collezione è ancora vuota</h3>
                   <p>Inizia subito aprendo un'espansione, cercando una carta o usando lo scanner fotocamera!</p>
                   <div style="display:flex;gap:8px;justify-content:center;flex-wrap:wrap;margin-top:10px;">
                     <button type="button" class="btn btn-primary btn-sm" data-action="go-expansions">📦 Espansioni</button>
                     <button type="button" class="btn btn-outline btn-sm" data-action="go-search">🔎 Cerca Carte</button>
                     <button type="button" class="btn btn-outline btn-sm" data-action="go-scanner">📷 Scanner</button>
                   </div>
                 </div>`
              : visible.length === 0
              ? `<div class="empty-state">
                   <h3>Nessuna carta corrisponde ai filtri</h3>
                   <p>Prova a rimuovere uno dei filtri attivi.</p>
                   <button type="button" class="btn btn-outline btn-sm" data-action="reset-filters">Azzera filtri</button>
                 </div>`
              : `<div class="col-entries-list">
                   ${visible.map((entry) => renderEntryRowHtml(entry)).join('')}
                 </div>
                 ${
                   remaining > 0
                     ? `<div style="display:flex;justify-content:center;margin-top:12px;">
                          <button type="button" class="btn btn-outline btn-sm" data-action="load-more">
                            Mostra altre carte (${remaining} rimanenti)
                          </button>
                        </div>`
                     : ''
                 }`
          }
        </div>
      </section>

      <!-- 4. iPhone Home Screen PWA Guide -->
      <section class="panel" style="padding:14px;">
        <div class="col-section-title">
          <span>📱 Salva su Schermata Home iPhone</span>
        </div>

        ${
          standalone
            ? `<div class="col-pwa-installed">
                 <span style="font-size:1.5rem;">✓</span>
                 <div>
                   <strong style="color:var(--emerald,#34d399);">App installata in modalità Schermata Home!</strong>
                   <p style="margin:2px 0 0;font-size:0.82rem;color:var(--text-secondary,#a2acc2);">
                     Stai già usando Alfredo's Collection a tutto schermo con salvataggio locale automatico.
                   </p>
                 </div>
               </div>`
            : `<p style="margin:0;font-size:0.84rem;color:var(--text-secondary,#a2acc2);">
                 Installa <strong>Alfredo's Collection</strong> come una vera App sul tuo iPhone in 10 secondi (senza App Store):
               </p>
               <div class="col-pwa-steps">
                 <div class="col-pwa-step">
                   <span class="col-pwa-num">1</span>
                   <div>
                     <strong style="font-size:0.86rem;">Tocca Condividi <span class="col-pwa-icon-chip">↑</span></strong>
                     <p style="margin:4px 0 0;font-size:0.78rem;color:var(--text-secondary,#a2acc2);">
                       Nella barra in basso di <strong>Safari</strong> su iPhone, tocca l'icona quadrato con la freccia verso l'alto.
                     </p>
                   </div>
                 </div>

                 <div class="col-pwa-step">
                   <span class="col-pwa-num">2</span>
                   <div>
                     <strong style="font-size:0.86rem;">"Aggiungi alla schermata Home"</strong>
                     <p style="margin:4px 0 0;font-size:0.78rem;color:var(--text-secondary,#a2acc2);">
                       Scorri il menu verso il basso, tocca <span class="col-pwa-icon-chip">+</span> <em>Aggiungi alla schermata Home</em> e poi <strong>Aggiungi</strong>.
                     </p>
                   </div>
                 </div>

                 <div class="col-pwa-step">
                   <span class="col-pwa-num">3</span>
                   <div>
                     <strong style="font-size:0.86rem;">Aprila a tutto schermo</strong>
                     <p style="margin:4px 0 0;font-size:0.78rem;color:var(--text-secondary,#a2acc2);">
                       Avvia l'icona dalla tua Home: interfaccia a schermo intero, scanner fotocamera rapido e collezione salvata anche offline!
                     </p>
                   </div>
                 </div>
               </div>`
        }
      </section>

      <!-- 5. Account & Cloud Sync (iPhone <-> PC) -->
      ${renderCloudSyncCardHtml()}

      <!-- 6. Backup, Preferences & Export -->
      <section class="panel" style="padding:14px;">
        <div class="col-section-title">
          <span>💾 Backup, Preferenze &amp; Esportazione Dati</span>
        </div>
        <p style="margin:0;font-size:0.83rem;color:var(--text-secondary,#a2acc2);">
          I tuoi dati sono sempre salvati al sicuro su questo dispositivo (IndexedDB). Esporta periodicamente un backup JSON o attiva il Sync Cloud qui sopra.
        </p>

        <input
          type="file"
          id="col-import-file-input"
          accept=".json,application/json"
          style="display:none;"
        />

        <div class="col-backup-actions">
          <div class="col-backup-card">
            <h4>⬇ Esporta Backup JSON</h4>
            <p>Salva l'intera collezione e le Cartelle con rarità, condizioni, lingue e note in un file ripristinabile.</p>
            <button type="button" class="btn btn-primary btn-sm" data-action="export-json">
              Scarica JSON
            </button>
          </div>

          <div class="col-backup-card">
            <h4>⬆ Importa Backup JSON</h4>
            <p>Ripristina un backup da iPhone o PC scegliendo se unire o sostituire la collezione.</p>
            <button type="button" class="btn btn-outline btn-sm" data-action="trigger-import-json">
              Scegli file JSON
            </button>
          </div>

          <div class="col-backup-card">
            <h4>📊 Esporta CSV (Excel)</h4>
            <p>Foglio compatibile con Excel, Google Sheets e Cardmarket con prezzi stimati in €.</p>
            <button type="button" class="btn btn-outline btn-sm" data-action="export-csv" ${entries.length === 0 ? 'disabled' : ''}>
              Scarica CSV
            </button>
          </div>
        </div>

        <div class="col-prefs-row">
          <div>
            <strong style="font-size:0.88rem;color:var(--text-primary,#f5f7fb);">📁 Cartelle &amp; Preferenze di Alfredo</strong>
            <p style="margin:2px 0 0;font-size:0.78rem;color:var(--text-secondary,#a2acc2);">
              Modifica lingua predefinita, obiettivo collezione o aggiungi/rimuovi Cartelle senza perdere nessuna carta.
            </p>
          </div>
          <div class="col-prefs-actions">
            <button type="button" class="btn btn-outline btn-sm" data-action="open-onboarding-interview">
              ✨ Modifica Preferenze / Riapri Intervista Alfredo
            </button>
          </div>
        </div>

        <div class="col-danger-zone">
          <span style="font-size:0.78rem;color:var(--text-muted,#7f8aa3);">
            Zona di pericolo: esporta sempre prima un backup JSON.
          </span>
          <div class="col-prefs-actions">
            ${
              entries.length > 0
                ? `<button type="button" class="btn btn-outline btn-sm" data-action="open-clear-confirm">
                     🗑 Svuota Solo Carte
                   </button>`
                : ''
            }
            <button type="button" class="btn btn-danger btn-sm" data-action="reset-vault-alfredo">
              🗑️ Resetta tutto e riparti da zero
            </button>
          </div>
        </div>
      </section>

      ${state.importModal.open ? renderImportModalHtml() : ''}
      ${state.clearConfirmOpen ? renderClearConfirmModalHtml(stats.totalCopies) : ''}
    </div>
  `;

  if (savedScrollY !== null) {
    requestAnimationFrame(() => {
      window.scrollTo({ top: savedScrollY, behavior: 'instant' });
    });
  }
}

function renderCloudSyncCardHtml() {
  const configured = cloudSync.isConfigured();
  const signedIn = cloudSync.isSignedIn();
  const user = cloudSync.getUser();
  const cfgSummary = cloudSync.getConfigSummary();
  const isSignUp = state.cloud.authMode === 'signup';
  const busy = state.cloud.busy;

  if (signedIn) {
    return `
      <section class="panel cloud-sync-card is-connected" style="padding:14px;">
        <div class="cloud-sync-header">
          <div>
            <div class="col-section-title" style="margin-bottom:4px;">
              <span>☁️ Account &amp; Sincronizzazione iPhone ↔ PC</span>
            </div>
            <div class="cloud-account-email">
              Account collegato: <strong>${escapeHtml(user?.email || 'Utente')}</strong>
            </div>
          </div>
          <span class="cloud-status-pill is-active">● Sync Cloud Attivo</span>
        </div>

        <p style="margin:0;font-size:0.82rem;color:var(--text-secondary,#a2acc2);">
          Carte e Cartelle si sincronizzano automaticamente tra iPhone e PC ogni volta che aggiungi o modifichi una carta.
        </p>

        ${
          state.cloud.error
            ? `<div class="cloud-feedback is-error">${escapeHtml(state.cloud.error)}</div>`
            : ''
        }
        ${
          state.cloud.notice
            ? `<div class="cloud-feedback is-notice">${escapeHtml(state.cloud.notice)}</div>`
            : ''
        }

        <div class="cloud-connected-actions">
          <button type="button" class="btn btn-primary btn-sm" data-action="cloud-sync-now" ${busy ? 'disabled' : ''}>
            ${busy ? '⏳ Sincronizzazione...' : '🔄 Sincronizza Ora'}
          </button>
          <button type="button" class="btn btn-outline btn-sm" data-action="cloud-sign-out" ${busy ? 'disabled' : ''}>
            Esci
          </button>
        </div>
      </section>
    `;
  }

  if (configured) {
    return `
      <section class="panel cloud-sync-card" style="padding:14px;">
        <div class="cloud-sync-header">
          <div>
            <div class="col-section-title" style="margin-bottom:4px;">
              <span>☁️ Account &amp; Sincronizzazione iPhone ↔ PC</span>
            </div>
            <p style="margin:0;font-size:0.82rem;color:var(--text-secondary,#a2acc2);">
              Accedi con la stessa email su iPhone e PC per avere sempre la tua collezione sincronizzata in tempo reale.
            </p>
          </div>
          <span class="cloud-status-pill is-ready">● Cloud Pronto</span>
        </div>

        <div class="pill-group cloud-auth-tabs" role="tablist" aria-label="Modalità account">
          <button type="button" class="pill ${!isSignUp ? 'active' : ''}" data-cloud-mode="signin">
            Accedi
          </button>
          <button type="button" class="pill ${isSignUp ? 'active' : ''}" data-cloud-mode="signup">
            Crea nuovo account
          </button>
        </div>

        <form id="col-cloud-auth-form" class="cloud-auth-form">
          <div class="cloud-auth-fields">
            <label class="cloud-field">
              <span>Email</span>
              <input
                type="email"
                id="col-cloud-email"
                class="input"
                placeholder="alfredo@esempio.it"
                value="${escapeHtml(state.cloud.email)}"
                autocomplete="email"
                required
              />
            </label>
            <label class="cloud-field">
              <span>Password</span>
              <input
                type="password"
                id="col-cloud-password"
                class="input"
                placeholder="Minimo 6 caratteri"
                value="${escapeHtml(state.cloud.password)}"
                autocomplete="${isSignUp ? 'new-password' : 'current-password'}"
                minlength="6"
                required
              />
            </label>
          </div>

          <div class="cloud-reassure">
            🛡️ Le carte già salvate su questo dispositivo verranno unite automaticamente al tuo account senza perdere nulla.
          </div>

          ${
            state.cloud.error
              ? `<div class="cloud-feedback is-error">${escapeHtml(state.cloud.error)}</div>`
              : ''
          }
          ${
            state.cloud.notice
              ? `<div class="cloud-feedback is-notice">${escapeHtml(state.cloud.notice)}</div>`
              : ''
          }

          <div class="cloud-auth-submit-row">
            <button type="submit" class="btn btn-primary btn-sm" ${busy ? 'disabled' : ''}>
              ${
                busy
                  ? '⏳ Connessione...'
                  : isSignUp
                  ? '✨ Crea Account e Sincronizza'
                  : '☁️ Accedi e Sincronizza'
              }
            </button>
          </div>
        </form>

        ${
          cfgSummary.hasCustomConfig
            ? `<details class="cloud-cfg-details">
                 <summary>⚙️ Modifica configurazione Supabase salvata</summary>
                 <div style="margin-top:8px;display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;font-size:0.78rem;color:var(--text-secondary);">
                   <span>URL attivo: <code class="mono">${escapeHtml(cfgSummary.supabaseUrl)}</code></span>
                   <button type="button" class="btn btn-ghost btn-sm" data-action="cloud-clear-cfg">Rimuovi config locale</button>
                 </div>
               </details>`
            : ''
        }
      </section>
    `;
  }

  return `
    <section class="panel cloud-sync-card" style="padding:14px;">
      <div class="cloud-sync-header">
        <div>
          <div class="col-section-title" style="margin-bottom:4px;">
            <span>☁️ Account &amp; Sincronizzazione iPhone ↔ PC</span>
          </div>
          <p style="margin:0;font-size:0.82rem;color:var(--text-secondary,#a2acc2);">
            Collega Supabase per sincronizzare automaticamente carte e cartelle tra iPhone e PC. Nel frattempo, tutti i tuoi dati restano salvati in sicurezza sul dispositivo e puoi trasferirli in ogni momento con <strong>Esporta / Importa JSON</strong> qui sotto.
          </p>
        </div>
        <span class="cloud-status-pill is-pending">○ Sync Cloud pronto da attivare (Supabase)</span>
      </div>

      ${
        state.cloud.error
          ? `<div class="cloud-feedback is-error">${escapeHtml(state.cloud.error)}</div>`
          : ''
      }
      ${
        state.cloud.notice
          ? `<div class="cloud-feedback is-notice">${escapeHtml(state.cloud.notice)}</div>`
          : ''
      }

      <details class="cloud-cfg-details">
        <summary>⚙️ Configura Supabase (URL + Anon Key)</summary>
        <form id="col-cloud-cfg-form" class="cloud-auth-form" style="margin-top:10px;">
          <div class="cloud-auth-fields">
            <label class="cloud-field">
              <span>Supabase Project URL</span>
              <input
                type="url"
                id="col-cloud-cfg-url"
                class="input"
                placeholder="https://xxxxxxxxxxxx.supabase.co"
                value="${escapeHtml(state.cloud.cfgUrl)}"
                required
              />
            </label>
            <label class="cloud-field">
              <span>Supabase Anon Key (pubblica)</span>
              <input
                type="text"
                id="col-cloud-cfg-key"
                class="input"
                placeholder="eyJhbGciOiJIUzI1NiIs..."
                value="${escapeHtml(state.cloud.cfgAnonKey)}"
                required
              />
            </label>
          </div>
          <div class="cloud-auth-submit-row">
            <button type="submit" class="btn btn-primary btn-sm">
              💾 Salva e Attiva Cloud Sync
            </button>
          </div>
        </form>
      </details>
    </section>
  `;
}

function renderEntryRowHtml(entry) {
  const rarityInfo = getRarityInfo(entry.rarity);
  const imgUrl = getCardImageUrl(entry.cardId, 'small', true);
  const directUrl = getDirectCardImageUrl(entry.cardId, 'small');
  const flag = getLanguageFlag(entry.language);
  const extraTradable = entry.quantity >= 2 ? entry.quantity - 1 : 0;

  return `
    <article class="col-entry-card" data-entry-key="${escapeHtml(entry.rowKey)}">
      <div
        class="col-entry-thumb"
        data-action="open-entry-modal"
        data-entry-key="${escapeHtml(entry.rowKey)}"
        title="Apri dettagli carta"
      >
        <img
          src="${escapeHtml(imgUrl)}"
          data-fallback-src="${escapeHtml(directUrl)}"
          alt="${escapeHtml(entry.cardName)}"
          loading="lazy"
          decoding="async"
          onerror="if(!this.dataset.fb){this.dataset.fb='1';this.src=this.dataset.fallbackSrc;}"
        />
      </div>

      <div class="col-entry-main">
        <div class="col-entry-title-row">
          <div
            class="col-entry-name"
            data-action="open-entry-modal"
            data-entry-key="${escapeHtml(entry.rowKey)}"
          >
            ${escapeHtml(entry.cardName)}
          </div>
          <span class="col-entry-total-val">
            ${entry.totalValueEur > 0 ? escapeHtml(formatEur(entry.totalValueEur)) : '—'}
          </span>
        </div>

        ${
          entry.setName
            ? `<button
                 type="button"
                 class="col-entry-set-link"
                 data-open-expansion="${escapeHtml(entry.setName)}"
                 title="Apri espansione ${escapeHtml(entry.setName)}"
               >
                 ${escapeHtml(entry.setName)}
               </button>`
            : ''
        }

        <div class="col-entry-tags">
          ${entry.setCode ? `<span class="col-meta-tag">${escapeHtml(entry.setCode)}</span>` : ''}
          <span class="rarity-badge ${escapeHtml(rarityInfo.css)}" title="${escapeHtml(entry.rarity)}">${escapeHtml(rarityInfo.short)}</span>
          <span class="col-meta-tag">${flag} ${escapeHtml(entry.language)}</span>
          <span class="col-meta-tag">${escapeHtml(entry.condition)}</span>
          <span class="col-meta-tag">${escapeHtml(getEditionLabel(entry.edition))}</span>
          ${
            extraTradable > 0
              ? `<span class="col-meta-tag is-trade">🔄 ${extraTradable} scambiabil${extraTradable === 1 ? 'e' : 'i'}</span>`
              : ''
          }
        </div>

        <div class="col-entry-bottom">
          <span class="col-unit-price">
            ${entry.unitPriceEur > 0 ? `${escapeHtml(formatEur(entry.unitPriceEur))} cad.` : 'Prezzo N/D'}
          </span>
          <div class="qty-stepper">
            <button
              type="button"
              class="qty-btn"
              data-action="entry-dec"
              data-entry-key="${escapeHtml(entry.rowKey)}"
              aria-label="Rimuovi 1 copia"
            >−</button>
            <span class="qty-badge">${entry.quantity}</span>
            <button
              type="button"
              class="qty-btn"
              data-action="entry-inc"
              data-entry-key="${escapeHtml(entry.rowKey)}"
              aria-label="Aggiungi 1 copia"
            >+</button>
          </div>
        </div>
      </div>
    </article>
  `;
}

function renderImportModalHtml() {
  const { fileName, detectedCount, merge, busy } = state.importModal;
  return `
    <div class="modal-backdrop" data-action="close-import-backdrop">
      <div class="modal-sheet" role="dialog" aria-modal="true" aria-label="Importa Backup JSON">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:10px;">
          <h3 style="margin:0;font-size:1.05rem;">⬆ Importa Backup JSON</h3>
          <button type="button" class="btn btn-ghost btn-icon" data-action="close-import-modal" aria-label="Chiudi">✕</button>
        </div>

        <p style="margin:0 0 12px;font-size:0.84rem;color:var(--text-secondary,#a2acc2);">
          File selezionato: <strong>${escapeHtml(fileName)}</strong>
          ${detectedCount !== null ? ` (${detectedCount} voci rilevate)` : ''}
        </p>

        <div style="display:flex;flex-direction:column;gap:8px;margin-bottom:14px;">
          <button
            type="button"
            class="col-radio-card ${merge ? 'is-selected' : ''}"
            data-import-mode="merge"
            style="text-align:left;color:inherit;font:inherit;"
          >
            <span>${merge ? '◉' : '○'}</span>
            <div>
              <strong>Unisci alla collezione attuale (Consigliato)</strong>
              <p style="margin:2px 0 0;font-size:0.78rem;color:var(--text-secondary,#a2acc2);">
                Mantiene le carte già presenti e aggiunge/somma quelle del backup.
              </p>
            </div>
          </button>

          <button
            type="button"
            class="col-radio-card ${!merge ? 'is-selected' : ''}"
            data-import-mode="replace"
            style="text-align:left;color:inherit;font:inherit;"
          >
            <span>${!merge ? '◉' : '○'}</span>
            <div>
              <strong style="color:var(--danger,#f87171);">Sostituisci l'intera collezione</strong>
              <p style="margin:2px 0 0;font-size:0.78rem;color:var(--text-secondary,#a2acc2);">
                Cancella le carte attuali e ripristina esattamente lo stato del file backup.
              </p>
            </div>
          </button>
        </div>

        <div style="display:flex;justify-content:flex-end;gap:8px;">
          <button type="button" class="btn btn-ghost btn-sm" data-action="close-import-modal" ${busy ? 'disabled' : ''}>
            Annulla
          </button>
          <button type="button" class="btn btn-primary btn-sm" data-action="confirm-import-json" ${busy ? 'disabled' : ''}>
            ${busy ? 'Importazione...' : merge ? 'Unisci Backup' : 'Sostituisci Collezione'}
          </button>
        </div>
      </div>
    </div>
  `;
}

function renderClearConfirmModalHtml(totalCopies) {
  return `
    <div class="modal-backdrop" data-action="close-clear-backdrop">
      <div class="modal-sheet" role="dialog" aria-modal="true" aria-label="Conferma svuotamento collezione">
        <h3 style="margin:0 0 8px;color:var(--danger,#f87171);">🗑 Svuotare tutta la collezione?</h3>
        <p style="margin:0 0 14px;font-size:0.85rem;color:var(--text-secondary,#a2acc2);">
          Stai per rimuovere tutte le <strong>${totalCopies}</strong> carte salvate. Questa azione non può essere annullata se non hai scaricato un backup JSON.
        </p>
        <div style="display:flex;justify-content:flex-end;gap:8px;">
          <button type="button" class="btn btn-ghost btn-sm" data-action="close-clear-confirm">Annulla</button>
          <button type="button" class="btn btn-danger btn-sm" data-action="confirm-clear-collection">Sì, svuota tutto</button>
        </div>
      </div>
    </div>
  `;
}

/* ---------------- Actions ---------------- */

function getTodayIsoDate() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function triggerDownload(filename, content, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function buildFallbackCardFromEntry(entry) {
  return {
    id: Number(entry.cardId) || entry.cardId,
    name: entry.cardNameEn || entry.cardName,
    name_it: entry.cardName,
    type: entry.cardType || 'Card',
    desc: '',
    card_sets: entry.setName
      ? [
          {
            set_name: entry.setName,
            set_code: entry.setCode,
            set_rarity: entry.rarity,
            set_price: String(entry.unitPriceEur || 0),
          },
        ]
      : [],
    card_prices: [
      {
        cardmarket_price: String(entry.unitPriceEur || 0),
      },
    ],
  };
}

async function handleOpenEntryModal(entry) {
  if (!entry) return;
  const options = {
    preferredSetName: entry.setName || null,
    preferredSetCode: entry.setCode || null,
    preferredRarity: entry.rarity || null,
  };

  if (cardLookupCache.has(entry.cardId)) {
    openCardModal(cardLookupCache.get(entry.cardId), options);
    return;
  }

  state.openingCardId = entry.cardId;
  try {
    const results = await api.lookupByCodeOrPasscode(entry.cardId);
    const matched =
      (Array.isArray(results) &&
        (results.find((c) => String(c.id) === String(entry.cardId)) || results[0])) ||
      null;
    if (matched) {
      cardLookupCache.set(entry.cardId, matched);
      openCardModal(matched, options);
      return;
    }
  } catch {
    // Offline fallback below
  } finally {
    state.openingCardId = null;
  }

  openCardModal(buildFallbackCardFromEntry(entry), options);
}

async function handleAdjustEntry(entry, delta) {
  if (!entry) return;
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      navigator.vibrate(10);
    }
    const cardObj = cardLookupCache.get(entry.cardId) || buildFallbackCardFromEntry(entry);
    const setEntry = {
      set_name: entry.setName,
      set_code: entry.setCode,
      set_rarity: entry.rarity,
      set_price: String(entry.unitPriceEur || 0),
    };
    await store.adjustCard({
      card: cardObj,
      setEntry,
      quantityDelta: delta,
      condition: entry.condition,
      edition: entry.edition,
      language: entry.language,
      notes: entry.notes,
    });
    showToast(
      `${delta > 0 ? '+1' : '−1'} ${entry.cardName}`,
      delta > 0 ? 'success' : 'info',
      1400
    );
  } catch (err) {
    showToast(err?.message || 'Errore aggiornamento quantità.', 'error');
  }
}

function handleExportJson() {
  try {
    const json = store.exportBackupJSON();
    const filename = `alfredo-ygo-collection-${getTodayIsoDate()}.json`;
    triggerDownload(filename, json, 'application/json;charset=utf-8');
    showToast(`Backup scaricato: ${filename}`, 'success');
  } catch (err) {
    showToast(err?.message || 'Errore durante l’esportazione JSON.', 'error');
  }
}

function handleExportCsv() {
  try {
    let csv = store.exportCollectionCSV();
    if (csv && !csv.startsWith('\uFEFF')) {
      csv = '\uFEFF' + csv;
    }
    const filename = `alfredo-ygo-collection-${getTodayIsoDate()}.csv`;
    triggerDownload(filename, csv, 'text/csv;charset=utf-8');
    showToast(`CSV esportato: ${filename}`, 'success');
  } catch (err) {
    showToast(err?.message || 'Errore durante l’esportazione CSV.', 'error');
  }
}

function detectBackupEntryCount(parsed) {
  if (Array.isArray(parsed)) return parsed.length;
  if (parsed && Array.isArray(parsed.entries)) return parsed.entries.length;
  if (parsed && Array.isArray(parsed.items)) return parsed.items.length;
  if (parsed && parsed.entries && typeof parsed.entries === 'object') {
    return Object.keys(parsed.entries).length;
  }
  if (parsed && parsed.collection && typeof parsed.collection === 'object') {
    return Array.isArray(parsed.collection)
      ? parsed.collection.length
      : Object.keys(parsed.collection).length;
  }
  return null;
}

async function handleImportFileSelected(file) {
  if (!file) return;
  try {
    const text = await file.text();
    const parsed = JSON.parse(text);
    state.importModal = {
      open: true,
      fileName: file.name,
      jsonText: text,
      detectedCount: detectBackupEntryCount(parsed),
      merge: true,
      busy: false,
    };
    renderView(true);
  } catch {
    showToast('File JSON non valido o danneggiato.', 'error');
  }
}

async function handleConfirmImport() {
  if (!state.importModal.jsonText || state.importModal.busy) return;
  state.importModal.busy = true;
  renderView(true);
  try {
    await store.importBackupJSON(state.importModal.jsonText, {
      merge: state.importModal.merge,
    });
    const wasMerge = state.importModal.merge;
    state.importModal.open = false;
    state.importModal.jsonText = '';
    state.importModal.busy = false;
    renderView(true);
    showToast(
      wasMerge ? 'Backup unito alla collezione!' : 'Collezione ripristinata dal backup!',
      'success'
    );
  } catch (err) {
    state.importModal.busy = false;
    renderView(true);
    showToast(err?.message || 'Errore durante l’importazione del backup.', 'error');
  }
}

/* ---------------- Event Delegation ---------------- */

function bindEvents(containerEl) {
  let searchTimer = null;

  containerEl.addEventListener('input', (e) => {
    const target = e.target;
    if (!(target instanceof HTMLInputElement)) return;
    if (target.id === 'col-cloud-email') {
      state.cloud.email = target.value;
      return;
    }
    if (target.id === 'col-cloud-password') {
      state.cloud.password = target.value;
      return;
    }
    if (target.id === 'col-cloud-cfg-url') {
      state.cloud.cfgUrl = target.value;
      return;
    }
    if (target.id === 'col-cloud-cfg-key') {
      state.cloud.cfgAnonKey = target.value;
      return;
    }
    if (target.id === 'col-search-input') {
      state.query = target.value;
      state.displayLimit = PAGE_SIZE;
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        const selStart = target.selectionStart;
        const selEnd = target.selectionEnd;
        renderView(true);
        const nextInput = containerEl.querySelector('#col-search-input');
        if (nextInput) {
          nextInput.focus();
          if (typeof selStart === 'number') nextInput.setSelectionRange(selStart, selEnd);
        }
      }, 90);
    }
  });

  containerEl.addEventListener('change', (e) => {
    const target = e.target;
    if (target instanceof HTMLInputElement && target.id === 'col-import-file-input') {
      const file = target.files?.[0];
      target.value = '';
      if (file) handleImportFileSelected(file);
      return;
    }

    if (!(target instanceof HTMLSelectElement)) return;
    if (target.id === 'col-filter-lang') {
      state.language = target.value;
      state.displayLimit = PAGE_SIZE;
      renderView(true);
    } else if (target.id === 'col-filter-cond') {
      state.condition = target.value;
      state.displayLimit = PAGE_SIZE;
      renderView(true);
    } else if (target.id === 'col-filter-rarity') {
      state.rarity = target.value;
      state.displayLimit = PAGE_SIZE;
      renderView(true);
    } else if (target.id === 'col-sort-by') {
      state.sortBy = target.value;
      renderView(true);
    }
  });

  containerEl.addEventListener('submit', async (e) => {
    const form = e.target;
    if (!(form instanceof HTMLFormElement)) return;

    if (form.id === 'col-cloud-auth-form') {
      e.preventDefault();
      if (state.cloud.busy) return;
      const email = state.cloud.email.trim();
      const password = state.cloud.password;
      if (!email || !password) return;

      state.cloud.busy = true;
      state.cloud.error = '';
      state.cloud.notice = '';
      renderView(true);

      try {
        if (state.cloud.authMode === 'signup') {
          const res = await cloudSync.signUp(email, password);
          state.cloud.busy = false;
          state.cloud.password = '';
          if (res?.needsEmailConfirmation) {
            state.cloud.notice = 'Account creato! Controlla la tua email per confermare l’indirizzo e poi accedi.';
            state.cloud.authMode = 'signin';
            showToast('Controlla la tua email per confermare l’account!', 'info', 4000);
          } else {
            state.cloud.notice = 'Account creato e collezione sincronizzata sul Cloud!';
            showToast('Account attivo · Sync Cloud completato!', 'success', 3000);
          }
        } else {
          await cloudSync.signIn(email, password);
          state.cloud.busy = false;
          state.cloud.password = '';
          state.cloud.notice = 'Accesso effettuato! Le carte locali e cloud sono state unite.';
          showToast('Sync Cloud attivo! Carte unite senza perdite.', 'success', 3000);
        }
      } catch (err) {
        state.cloud.busy = false;
        state.cloud.error = err?.message || 'Errore durante l’autenticazione Cloud.';
        showToast(state.cloud.error, 'error', 3600);
      }
      renderView(true);
      return;
    }

    if (form.id === 'col-cloud-cfg-form') {
      e.preventDefault();
      const url = state.cloud.cfgUrl.trim();
      const key = state.cloud.cfgAnonKey.trim();
      if (!url || !key) {
        state.cloud.error = 'Inserisci sia l’URL Supabase sia la Anon Key.';
        renderView(true);
        return;
      }
      cloudSync.saveCustomConfig({ supabaseUrl: url, supabaseAnonKey: key });
      state.cloud.error = '';
      state.cloud.notice = 'Configurazione Supabase salvata! Ora puoi accedere o creare il tuo account.';
      showToast('Supabase configurato! Accedi ora.', 'success', 2800);
      renderView(true);
    }
  });

  containerEl.addEventListener('click', async (e) => {
    const target = e.target instanceof Element ? e.target : null;
    if (!target) return;

    // 1. Jump directly to an expansion from an owned card
    const expLink = target.closest('[data-open-expansion]');
    if (expLink) {
      e.stopPropagation();
      const setName = expLink.getAttribute('data-open-expansion');
      if (setName) {
        navigateTo('expansions', { setName });
        vaultBus.emit(VAULT_EVENTS.OPEN_EXPANSION, { setName });
      }
      return;
    }

    // 2. Click on rarity breakdown row to filter
    const rarityRow = target.closest('[data-filter-rarity]');
    if (rarityRow) {
      const r = rarityRow.getAttribute('data-filter-rarity');
      state.rarity = state.rarity === r ? 'all' : r || 'all';
      state.displayLimit = PAGE_SIZE;
      renderView(true);
      return;
    }

    // 3. Import mode selector
    const importModeBtn = target.closest('[data-import-mode]');
    if (importModeBtn) {
      state.importModal.merge = importModeBtn.getAttribute('data-import-mode') !== 'replace';
      renderView(true);
      return;
    }

    // 3b. Cloud Auth mode switcher (Accedi / Crea nuovo account)
    const cloudModeBtn = target.closest('[data-cloud-mode]');
    if (cloudModeBtn) {
      const nextMode = cloudModeBtn.getAttribute('data-cloud-mode') === 'signup' ? 'signup' : 'signin';
      if (state.cloud.authMode !== nextMode) {
        state.cloud.authMode = nextMode;
        state.cloud.error = '';
        state.cloud.notice = '';
        renderView(true);
      }
      return;
    }

    // 4. Named actions
    const actionEl = target.closest('[data-action]');
    if (!actionEl) return;
    const action = actionEl.getAttribute('data-action');

    switch (action) {
      case 'go-expansions':
        navigateTo('expansions');
        break;

      case 'go-search':
        navigateTo('search');
        break;

      case 'go-scanner':
        navigateTo('scanner');
        break;

      case 'clear-search':
        state.query = '';
        state.displayLimit = PAGE_SIZE;
        renderView(true);
        containerEl.querySelector('#col-search-input')?.focus();
        break;

      case 'clear-rarity-filter':
        state.rarity = 'all';
        renderView(true);
        break;

      case 'quick-all':
        state.duplicatesOnly = false;
        state.firstEdOnly = false;
        state.displayLimit = PAGE_SIZE;
        renderView(true);
        break;

      case 'toggle-duplicates':
        state.duplicatesOnly = !state.duplicatesOnly;
        state.displayLimit = PAGE_SIZE;
        renderView(true);
        break;

      case 'toggle-first-ed':
        state.firstEdOnly = !state.firstEdOnly;
        state.displayLimit = PAGE_SIZE;
        renderView(true);
        break;

      case 'reset-filters':
        state.query = '';
        state.language = 'all';
        state.condition = 'all';
        state.rarity = 'all';
        state.firstEdOnly = false;
        state.duplicatesOnly = false;
        state.displayLimit = PAGE_SIZE;
        renderView(true);
        break;

      case 'load-more':
        state.displayLimit += PAGE_SIZE;
        renderView(true);
        break;

      case 'open-entry-modal': {
        const key = actionEl.getAttribute('data-entry-key');
        const entry = getNormalizedEntries().find((item) => item.rowKey === key);
        if (entry) await handleOpenEntryModal(entry);
        break;
      }

      case 'entry-inc': {
        e.stopPropagation();
        const key = actionEl.getAttribute('data-entry-key');
        const entry = getNormalizedEntries().find((item) => item.rowKey === key);
        if (entry) await handleAdjustEntry(entry, 1);
        break;
      }

      case 'entry-dec': {
        e.stopPropagation();
        const key = actionEl.getAttribute('data-entry-key');
        const entry = getNormalizedEntries().find((item) => item.rowKey === key);
        if (entry) await handleAdjustEntry(entry, -1);
        break;
      }

      case 'export-json':
        handleExportJson();
        break;

      case 'export-csv':
        handleExportCsv();
        break;

      case 'trigger-import-json':
        containerEl.querySelector('#col-import-file-input')?.click();
        break;

      case 'close-import-modal':
        state.importModal.open = false;
        renderView(true);
        break;

      case 'close-import-backdrop':
        if (target === actionEl) {
          state.importModal.open = false;
          renderView(true);
        }
        break;

      case 'confirm-import-json':
        await handleConfirmImport();
        break;

      case 'open-clear-confirm':
        state.clearConfirmOpen = true;
        renderView(true);
        break;

      case 'close-clear-confirm':
        state.clearConfirmOpen = false;
        renderView(true);
        break;

      case 'close-clear-backdrop':
        if (target === actionEl) {
          state.clearConfirmOpen = false;
          renderView(true);
        }
        break;

      case 'confirm-clear-collection':
        try {
          await store.clearCollection();
          state.clearConfirmOpen = false;
          renderView(false);
          showToast('Collezione svuotata.', 'info');
        } catch (err) {
          showToast(err?.message || 'Errore nello svuotamento collezione.', 'error');
        }
        break;

      case 'cloud-sync-now':
        if (state.cloud.busy) break;
        state.cloud.busy = true;
        state.cloud.error = '';
        state.cloud.notice = '';
        renderView(true);
        try {
          await cloudSync.syncNow({ silent: false });
          state.cloud.busy = false;
          state.cloud.notice = `Sincronizzato alle ${new Date().toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit' })}`;
          showToast('Collezione sincronizzata con il Cloud!', 'success', 2400);
        } catch (err) {
          state.cloud.busy = false;
          state.cloud.error = err?.message || 'Impossibile sincronizzare ora.';
          showToast(state.cloud.error, 'error', 3400);
        }
        renderView(true);
        break;

      case 'cloud-sign-out':
        state.cloud.busy = true;
        state.cloud.error = '';
        state.cloud.notice = '';
        renderView(true);
        try {
          await cloudSync.signOut();
          state.cloud.busy = false;
          state.cloud.notice = 'Disconnesso. I tuoi dati locali restano intatti su questo dispositivo.';
          showToast('Disconnesso dal Sync Cloud', 'info', 2400);
        } catch (err) {
          state.cloud.busy = false;
          state.cloud.error = err?.message || 'Errore durante la disconnessione.';
        }
        renderView(true);
        break;

      case 'cloud-clear-cfg':
        cloudSync.saveCustomConfig({ supabaseUrl: '', supabaseAnonKey: '' });
        state.cloud.cfgUrl = '';
        state.cloud.cfgAnonKey = '';
        state.cloud.notice = 'Configurazione Supabase locale rimossa.';
        showToast('Configurazione Supabase rimossa', 'info', 2200);
        renderView(true);
        break;

      case 'open-onboarding-interview':
        vaultBus.emit(VAULT_EVENTS.START_ONBOARDING, { mode: 'interview', startStep: 1 });
        break;

      case 'reset-vault-alfredo': {
        const confirm1 = window.confirm(
          '⚠️ ATTENZIONE: stai per cancellare TUTTE le carte e le Cartelle locali salvate su questo dispositivo per ripartire da zero.\n\nHai già scaricato un backup JSON? Vuoi proseguire?'
        );
        if (!confirm1) break;
        const confirm2 = window.confirm(
          'Conferma definitiva: confermi di voler azzerare tutte le carte e le Cartelle locali e riaprire la configurazione iniziale di Alfredo?'
        );
        if (!confirm2) break;
        try {
          await store.resetVaultForAlfredo();
          showToast('Vault azzerato. Puoi ripartire da zero!', 'info', 2800);
        } catch (err) {
          showToast(err?.message || 'Errore durante il reset del Vault.', 'error');
        }
        break;
      }

      default:
        break;
    }
  });
}

/* ---------------- Public Init ---------------- */

export function initCollectionView(containerEl) {
  if (!containerEl) return;
  injectScopedStyles();

  for (const unsub of unsubscribers) unsub();
  unsubscribers = [];

  state.rootEl = containerEl;

  if (!state.initialized) {
    state.initialized = true;
    bindEvents(containerEl);
  }

  unsubscribers.push(
    vaultBus.on(VAULT_EVENTS.COLLECTION_UPDATED, () => {
      renderView(true);
    })
  );

  unsubscribers.push(
    vaultBus.on(VAULT_EVENTS.FOLDERS_UPDATED, () => {
      renderView(true);
    })
  );

  unsubscribers.push(
    vaultBus.on(VAULT_EVENTS.CLOUD_AUTH_CHANGED, () => {
      renderView(true);
    })
  );

  renderView(false);
}
