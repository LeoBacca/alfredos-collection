/**
 * Expansions View — Catalogo Espansioni & Checklist "Ce l'ho / Mancanti"
 * Modulo ES browser zero-dipendenze per Alfredo's Collection PWA.
 */

import { api } from '../api.js';
import { store } from '../store.js';
import {
  VAULT_EVENTS,
  vaultBus,
  showToast,
  openCardModal,
  normalizeSetCode,
  getRarityInfo,
  getCardPriceEur,
  formatEur,
  getCardImageUrl,
  getDirectCardImageUrl,
  escapeHtml,
} from '../contracts.js';

const STORAGE_KEYS = {
  GRID_COLS: 'alfredo_exp_grid_cols',
  RAPID_MODE: 'alfredo_exp_rapid_mode',
  COUNT_MODE: 'alfredo_exp_count_mode',
};

const CATALOG_PAGE_SIZE = 72;

const state = {
  rootEl: null,
  initialized: false,
  mode: 'catalog', // 'catalog' | 'detail'

  // Catalog state
  allSets: [],
  setsLoading: false,
  setsError: null,
  catalogQuery: '',
  catalogFilter: 'all', // 'all' | 'started' | 'completed'
  catalogSort: 'newest', // 'newest' | 'oldest' | 'completion' | 'owned' | 'name'
  catalogLimit: CATALOG_PAGE_SIZE,
  catalogScrollY: 0,

  // Detail state
  currentSet: null,
  setCards: [],
  setCardsLoading: false,
  setCardsError: null,
  loadToken: 0,
  countMode: readStoredString(STORAGE_KEYS.COUNT_MODE, 'unique') === 'master' ? 'master' : 'unique',
  statusFilter: 'all', // 'all' | 'owned' | 'missing' | 'duplicates'
  rarityFilter: 'all',
  detailQuery: '',
  detailSort: 'set_number', // 'set_number' | 'price_desc' | 'rarity_desc' | 'name_asc'
  gridColsMobile: readStoredString(STORAGE_KEYS.GRID_COLS, '2') === '3' ? 3 : 2,
  rapidBinderMode: readStoredString(STORAGE_KEYS.RAPID_MODE, '0') === '1',
  selectedPrintIndex: new Map(), // cardId -> index in prints array
  missingModal: {
    open: false,
    format: 'cardmarket', // 'cardmarket' | 'notes'
    respectRarityFilter: false,
  },
};

let unsubscribers = [];

function readStoredString(key, fallback) {
  try {
    const val = window.localStorage?.getItem(key);
    return val != null ? val : fallback;
  } catch {
    return fallback;
  }
}

function writeStoredString(key, value) {
  try {
    window.localStorage?.setItem(key, String(value));
  } catch {
    // Ignore private browsing / storage quota errors
  }
}

function injectScopedStyles() {
  if (document.getElementById('vault-expansions-styles')) return;
  const style = document.createElement('style');
  style.id = 'vault-expansions-styles';
  style.textContent = `
    .exp-shell {
      display: flex;
      flex-direction: column;
      gap: 14px;
      padding-bottom: 24px;
    }

    .exp-hero {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
    }

    .exp-title {
      margin: 0;
      font-size: 1.3rem;
      font-weight: 800;
      letter-spacing: -0.02em;
      color: var(--text-primary, #f5f7fb);
    }

    .exp-subtitle {
      margin: 2px 0 0;
      font-size: 0.85rem;
      color: var(--text-secondary, #a2acc2);
    }

    .exp-controls-row {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
    }

    .exp-controls-row .search-bar-wrap {
      flex: 1 1 220px;
      min-width: 0;
      position: relative;
      display: flex;
      align-items: center;
    }

    .exp-search-input {
      width: 100%;
      padding-right: 34px;
    }

    .exp-clear-btn {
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
      display: inline-flex;
      align-items: center;
      justify-content: center;
      font-size: 0.85rem;
    }

    .exp-alias-hint {
      font-size: 0.78rem;
      color: var(--gold-bright, #f0cf65);
      padding: 4px 10px;
      border-radius: var(--radius-sm, 8px);
      background: rgba(212, 175, 55, 0.12);
      border: 1px solid var(--border-gold, rgba(212, 175, 55, 0.35));
    }

    .exp-catalog-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
      gap: 12px;
    }

    @media (max-width: 600px) {
      .exp-catalog-grid {
        grid-template-columns: 1fr;
      }
    }

    .exp-set-card {
      position: relative;
      display: flex;
      flex-direction: column;
      gap: 10px;
      padding: 14px;
      border-radius: var(--radius-md, 14px);
      background: var(--bg-card, #141926);
      border: 1px solid var(--border-subtle, rgba(255, 255, 255, 0.09));
      cursor: pointer;
      transition: transform 0.14s ease, border-color 0.16s ease, box-shadow 0.16s ease;
      text-align: left;
      width: 100%;
      color: inherit;
      font: inherit;
    }

    .exp-set-card:hover {
      border-color: var(--border-gold, rgba(212, 175, 55, 0.45));
      transform: translateY(-1px);
      box-shadow: 0 8px 22px rgba(0, 0, 0, 0.28);
    }

    .exp-set-card.is-started {
      border-color: rgba(212, 175, 55, 0.34);
    }

    .exp-set-card.is-completed {
      border-color: rgba(34, 197, 94, 0.48);
      background: linear-gradient(155deg, rgba(34, 197, 94, 0.08), var(--bg-card, #141926) 52%);
    }

    .exp-set-top {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 8px;
    }

    .exp-code-badge {
      display: inline-flex;
      align-items: center;
      padding: 3px 8px;
      border-radius: 6px;
      font-size: 0.72rem;
      font-weight: 800;
      letter-spacing: 0.05em;
      text-transform: uppercase;
      color: #151208;
      background: linear-gradient(135deg, var(--gold-bright, #f4d774), var(--gold, #c99b2c));
      flex-shrink: 0;
    }

    .exp-date-meta {
      font-size: 0.75rem;
      color: var(--text-muted, #7f8aa3);
      white-space: nowrap;
    }

    .exp-set-name {
      font-size: 0.98rem;
      font-weight: 700;
      line-height: 1.25;
      color: var(--text-primary, #f5f7fb);
      display: -webkit-box;
      -webkit-line-clamp: 2;
      -webkit-box-orient: vertical;
      overflow: hidden;
    }

    .exp-set-metrics {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      font-size: 0.8rem;
      color: var(--text-secondary, #a2acc2);
    }

    .exp-value-pill {
      font-size: 0.76rem;
      font-weight: 700;
      color: var(--emerald, #34d399);
      background: rgba(52, 211, 153, 0.12);
      padding: 2px 7px;
      border-radius: 999px;
      white-space: nowrap;
    }

    .exp-pct-label {
      font-weight: 700;
      color: var(--text-primary, #f5f7fb);
    }

    .exp-set-card.is-completed .exp-pct-label {
      color: var(--emerald, #34d399);
    }

    /* Sticky Detail Header */
    .exp-detail-sticky {
      position: sticky;
      top: calc(var(--safe-top, 0px) + 4px);
      z-index: 25;
      background: var(--bg-surface, rgba(16, 20, 31, 0.94));
      backdrop-filter: blur(14px);
      -webkit-backdrop-filter: blur(14px);
      border: 1px solid var(--border-subtle, rgba(255, 255, 255, 0.1));
      border-radius: var(--radius-md, 14px);
      padding: 12px 14px;
      display: flex;
      flex-direction: column;
      gap: 10px;
      box-shadow: 0 10px 28px rgba(0, 0, 0, 0.32);
    }

    .exp-detail-topbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
    }

    .exp-detail-title-group {
      display: flex;
      align-items: center;
      gap: 8px;
      min-width: 0;
      flex: 1 1 200px;
    }

    .exp-detail-heading {
      margin: 0;
      font-size: 1.06rem;
      font-weight: 800;
      color: var(--text-primary, #f5f7fb);
      line-height: 1.2;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .exp-detail-sub {
      font-size: 0.76rem;
      color: var(--text-muted, #7f8aa3);
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }

    .exp-progress-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      flex-wrap: wrap;
    }

    .exp-progress-main {
      flex: 1 1 220px;
      display: flex;
      flex-direction: column;
      gap: 5px;
    }

    .exp-progress-numbers {
      display: flex;
      align-items: baseline;
      justify-content: space-between;
      gap: 8px;
      font-size: 0.84rem;
    }

    .exp-progress-big {
      font-weight: 800;
      font-size: 0.96rem;
      color: var(--text-primary, #f5f7fb);
    }

    .exp-progress-track-lg {
      height: 10px;
    }

    /* Rapid Mode Switch */
    .exp-rapid-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      flex-wrap: wrap;
      padding: 10px 12px;
      border-radius: var(--radius-md, 12px);
      background: var(--bg-elevated, #1a2133);
      border: 1px solid var(--border-subtle, rgba(255, 255, 255, 0.08));
      transition: border-color 0.16s ease, background 0.16s ease;
    }

    .exp-rapid-bar.is-active {
      border-color: var(--gold, #d4af37);
      background: linear-gradient(90deg, rgba(212, 175, 55, 0.16), rgba(26, 33, 51, 0.95));
      box-shadow: 0 0 0 1px rgba(212, 175, 55, 0.25);
    }

    .exp-switch-btn {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      background: transparent;
      border: 0;
      color: var(--text-primary, #f5f7fb);
      cursor: pointer;
      padding: 0;
      font: inherit;
      font-weight: 700;
      font-size: 0.88rem;
    }

    .exp-switch-track {
      width: 42px;
      height: 24px;
      border-radius: 999px;
      background: rgba(255, 255, 255, 0.16);
      position: relative;
      transition: background 0.18s ease;
      flex-shrink: 0;
    }

    .exp-switch-thumb {
      position: absolute;
      top: 3px;
      left: 3px;
      width: 18px;
      height: 18px;
      border-radius: 50%;
      background: #fff;
      transition: transform 0.18s ease;
      box-shadow: 0 2px 6px rgba(0, 0, 0, 0.35);
    }

    .exp-rapid-bar.is-active .exp-switch-track {
      background: var(--gold, #d4af37);
    }

    .exp-rapid-bar.is-active .exp-switch-thumb {
      transform: translateX(18px);
      background: #141208;
    }

    .exp-rapid-hint {
      font-size: 0.76rem;
      color: var(--text-secondary, #a2acc2);
    }

    /* Filter Bars */
    .exp-status-pills {
      display: flex;
      gap: 6px;
      overflow-x: auto;
      padding-bottom: 2px;
      scrollbar-width: none;
    }

    .exp-status-pills::-webkit-scrollbar {
      display: none;
    }

    .exp-status-pills .pill {
      white-space: nowrap;
      flex-shrink: 0;
    }

    .exp-rarity-chips {
      display: flex;
      gap: 6px;
      overflow-x: auto;
      padding-bottom: 2px;
      scrollbar-width: none;
    }

    .exp-rarity-chips::-webkit-scrollbar {
      display: none;
    }

    .exp-rarity-chips .chip {
      white-space: nowrap;
      flex-shrink: 0;
    }

    /* Card Grid overrides for 2 vs 3 mobile columns */
    .exp-card-grid.exp-cols-mobile-3 {
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 8px;
    }

    @media (min-width: 640px) {
      .exp-card-grid.exp-cols-mobile-3 {
        grid-template-columns: repeat(auto-fill, minmax(168px, 1fr));
        gap: 12px;
      }
    }

    .exp-tile {
      display: flex;
      flex-direction: column;
      position: relative;
      overflow: hidden;
    }

    .exp-tile-media {
      position: relative;
      aspect-ratio: 59 / 86;
      background: rgba(0, 0, 0, 0.3);
      overflow: hidden;
      cursor: pointer;
      user-select: none;
      -webkit-tap-highlight-color: transparent;
    }

    .exp-tile-media img {
      width: 100%;
      height: 100%;
      object-fit: cover;
      display: block;
      transition: transform 0.2s ease, opacity 0.2s ease, filter 0.2s ease;
    }

    .exp-tile.is-missing .exp-tile-media img {
      opacity: 0.52;
      filter: grayscale(0.45);
    }

    .exp-tile.is-owned .exp-tile-media img {
      opacity: 1;
      filter: none;
    }

    .exp-tile-owned-flag {
      position: absolute;
      top: 6px;
      left: 6px;
      padding: 2px 7px;
      border-radius: 999px;
      font-size: 0.68rem;
      font-weight: 800;
      letter-spacing: 0.02em;
      pointer-events: none;
      backdrop-filter: blur(6px);
    }

    .exp-tile.is-owned .exp-tile-owned-flag {
      background: rgba(16, 185, 129, 0.92);
      color: #062218;
    }

    .exp-tile.is-missing .exp-tile-owned-flag {
      background: rgba(15, 20, 32, 0.78);
      color: var(--text-muted, #9aa4bc);
      border: 1px solid rgba(255, 255, 255, 0.14);
    }

    .exp-tile-info-btn {
      position: absolute;
      top: 6px;
      right: 6px;
      width: 26px;
      height: 26px;
      border-radius: 999px;
      border: 1px solid rgba(255, 255, 255, 0.2);
      background: rgba(10, 14, 24, 0.8);
      color: #fff;
      font-size: 0.78rem;
      font-weight: 700;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      backdrop-filter: blur(4px);
    }

    .exp-tile-body {
      padding: 8px;
      display: flex;
      flex-direction: column;
      gap: 5px;
      flex: 1;
    }

    .exp-cols-mobile-3 .exp-tile-body {
      padding: 6px;
      gap: 4px;
    }

    .exp-tile-name {
      font-size: 0.82rem;
      font-weight: 700;
      line-height: 1.2;
      color: var(--text-primary, #f5f7fb);
      display: -webkit-box;
      -webkit-line-clamp: 2;
      -webkit-box-orient: vertical;
      overflow: hidden;
      cursor: pointer;
    }

    .exp-cols-mobile-3 .exp-tile-name {
      font-size: 0.73rem;
      -webkit-line-clamp: 1;
    }

    .exp-tile-meta {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 4px;
      font-size: 0.7rem;
      color: var(--text-muted, #8b95ae);
    }

    .exp-tile-code {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 0.69rem;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .exp-tile-price {
      font-weight: 700;
      color: var(--gold-bright, #f0cf65);
      white-space: nowrap;
    }

    .exp-variants-row {
      display: flex;
      flex-wrap: wrap;
      gap: 3px;
      align-items: center;
    }

    .exp-variant-pill {
      display: inline-flex;
      align-items: center;
      gap: 3px;
      padding: 2px 5px;
      border-radius: 5px;
      font-size: 0.65rem;
      font-weight: 800;
      border: 1px solid rgba(255, 255, 255, 0.14);
      background: rgba(255, 255, 255, 0.05);
      color: var(--text-secondary, #a2acc2);
      cursor: pointer;
      line-height: 1.1;
    }

    .exp-variant-pill.is-selected {
      border-color: var(--gold-bright, #f0cf65);
      box-shadow: 0 0 0 1px rgba(240, 207, 101, 0.35);
      color: var(--text-primary, #fff);
    }

    .exp-variant-pill.has-qty::before {
      content: '';
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: var(--emerald, #34d399);
      display: inline-block;
    }

    .exp-tile-footer {
      margin-top: auto;
      padding-top: 4px;
    }

    .exp-tile-footer .qty-stepper {
      width: 100%;
      justify-content: space-between;
    }

    .exp-cols-mobile-3 .exp-tile-footer .qty-btn {
      min-width: 26px;
      height: 26px;
      padding: 0;
      font-size: 0.85rem;
    }

    .exp-rapid-flash {
      animation: expRapidPulse 0.32s ease;
    }

    @keyframes expRapidPulse {
      0% { transform: scale(0.96); }
      50% { transform: scale(1.02); }
      100% { transform: scale(1); }
    }

    .exp-load-more-wrap {
      display: flex;
      justify-content: center;
      padding-top: 8px;
    }

    .exp-missing-textarea {
      width: 100%;
      min-height: 230px;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 0.8rem;
      line-height: 1.45;
      resize: vertical;
      background: var(--bg-base, #0b0e17);
      color: var(--text-primary, #f5f7fb);
      border: 1px solid var(--border-subtle, rgba(255, 255, 255, 0.14));
      border-radius: var(--radius-sm, 8px);
      padding: 10px;
    }
  `;
  document.head.appendChild(style);
}

/* ---------------- Card & Set Helpers ---------------- */

function getCardDisplayName(card) {
  return card?.name_it || card?.it_name || card?.name || 'Carta sconosciuta';
}

function getCardEnglishName(card) {
  return card?.name_en || card?.name || card?.name_it || 'Unknown Card';
}

function getCardPrintsForSet(card, setName) {
  if (Array.isArray(card?.setPrints) && card.setPrints.length > 0) {
    return card.setPrints;
  }
  const lower = String(setName || '').toLowerCase();
  const matched = (card?.card_sets || []).filter(
    (s) => String(s?.set_name || '').toLowerCase() === lower
  );
  if (matched.length > 0) return matched;
  if (card?.setEntry) return [card.setEntry];
  return [
    {
      set_name: setName || '',
      set_code: '',
      set_rarity: 'Common',
      set_price: '0',
    },
  ];
}

function extractSetNumberSortKey(setCode) {
  const norm = normalizeSetCode(setCode || '');
  if (norm && norm.number) {
    const numMatch = norm.number.match(/^(\d+)([A-Z]?)$/);
    if (numMatch) {
      return Number(numMatch[1]) * 100 + (numMatch[2] ? numMatch[2].charCodeAt(0) : 0);
    }
  }
  const fallback = String(setCode || '').match(/(\d+)/);
  return fallback ? Number(fallback[1]) * 100 : 999999;
}

function getActivePrintForCard(card, setName) {
  const prints = getCardPrintsForSet(card, setName);
  const cardKey = String(card.id);

  // If rarity filter is active, prefer print matching that rarity
  if (state.rarityFilter !== 'all') {
    const matchingIdx = prints.findIndex(
      (p) => String(p.set_rarity || 'Common') === state.rarityFilter
    );
    if (matchingIdx >= 0) {
      return { prints, activeIndex: matchingIdx, activePrint: prints[matchingIdx] };
    }
  }

  const savedIdx = state.selectedPrintIndex.get(cardKey);
  if (typeof savedIdx === 'number' && savedIdx >= 0 && savedIdx < prints.length) {
    return { prints, activeIndex: savedIdx, activePrint: prints[savedIdx] };
  }

  return { prints, activeIndex: 0, activePrint: prints[0] };
}

function getPrintQty(setName, cardId, print) {
  return Number(
    store.getSetCardQty(setName, cardId, print?.set_code || null, print?.set_rarity || null)
  ) || 0;
}

function getCardSetTotalQty(setName, card) {
  const prints = getCardPrintsForSet(card, setName);
  let sum = 0;
  for (const p of prints) {
    sum += getPrintQty(setName, card.id, p);
  }
  // Fallback if store tracks entries without matching rarity/code
  if (sum === 0) {
    const anyQty = Number(store.getSetCardQty(setName, card.id, null, null)) || 0;
    return anyQty;
  }
  return sum;
}

function getCatalogSetStats(set) {
  const raw = store.getSetProgress(set.set_name, null, 'unique') || {};
  const ownedUnique = Number(raw.ownedUnique) || 0;
  const fallbackTotal = Number(set.num_of_cards) || 0;
  const totalUnique =
    Number(raw.totalUnique) > 0
      ? Number(raw.totalUnique)
      : Math.max(fallbackTotal, ownedUnique);
  const pctUnique =
    totalUnique > 0 ? Math.min(100, Math.round((ownedUnique / totalUnique) * 100)) : 0;
  const estimatedValueEur = Number(raw.estimatedValueEur) || 0;
  const totalCopies = Number(raw.totalCopies) || 0;
  return {
    ownedUnique,
    totalUnique,
    pctUnique,
    estimatedValueEur,
    totalCopies,
    isStarted: ownedUnique > 0 || totalCopies > 0,
    isCompleted: totalUnique > 0 && ownedUnique >= totalUnique,
  };
}

function computeDetailProgress() {
  const setName = state.currentSet?.set_name || '';
  const cards = state.setCards || [];
  const raw = store.getSetProgress(setName, cards, state.countMode) || {};

  let ownedUnique = Number(raw.ownedUnique);
  let totalUnique = Number(raw.totalUnique);
  let ownedPrints = Number(raw.ownedPrints);
  let totalPrints = Number(raw.totalPrints);
  let totalCopies = Number(raw.totalCopies) || 0;
  let estimatedValueEur = Number(raw.estimatedValueEur) || 0;

  // Defensive calculation if store returned partial fields
  if (!Number.isFinite(totalUnique) || totalUnique === 0) {
    totalUnique = cards.length || Number(state.currentSet?.num_of_cards) || 0;
  }
  if (!Number.isFinite(ownedUnique) || !Number.isFinite(totalPrints) || totalPrints === 0) {
    let calcOwnedU = 0;
    let calcOwnedP = 0;
    let calcTotalP = 0;
    for (const card of cards) {
      const prints = getCardPrintsForSet(card, setName);
      calcTotalP += prints.length;
      let anyOwned = false;
      for (const p of prints) {
        if (getPrintQty(setName, card.id, p) > 0) {
          calcOwnedP += 1;
          anyOwned = true;
        }
      }
      if (!anyOwned && getCardSetTotalQty(setName, card) > 0) {
        anyOwned = true;
        calcOwnedP += 1;
      }
      if (anyOwned) calcOwnedU += 1;
    }
    if (!Number.isFinite(ownedUnique)) ownedUnique = calcOwnedU;
    if (!Number.isFinite(totalPrints) || totalPrints === 0) totalPrints = calcTotalP || totalUnique;
    if (!Number.isFinite(ownedPrints)) ownedPrints = calcOwnedP;
  }

  const pctUnique =
    Number.isFinite(Number(raw.pctUnique)) && totalUnique > 0
      ? Math.min(100, Math.round(Number(raw.pctUnique)))
      : totalUnique > 0
      ? Math.min(100, Math.round((ownedUnique / totalUnique) * 100))
      : 0;
  const pctPrints =
    Number.isFinite(Number(raw.pctPrints)) && totalPrints > 0
      ? Math.min(100, Math.round(Number(raw.pctPrints)))
      : totalPrints > 0
      ? Math.min(100, Math.round((ownedPrints / totalPrints) * 100))
      : 0;

  return {
    ownedUnique,
    totalUnique,
    pctUnique,
    ownedPrints,
    totalPrints,
    pctPrints,
    totalCopies,
    estimatedValueEur,
  };
}

function formatDateIt(dateStr) {
  if (!dateStr) return 'Data N/D';
  const match = String(dateStr).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return String(dateStr);
  return `${match[3]}/${match[2]}/${match[1]}`;
}

/* ---------------- Catalog Filtering & Rendering ---------------- */

function getFilteredSortedSets() {
  const qRaw = state.catalogQuery.trim();
  const qLower = qRaw.toLowerCase();
  const norm = qRaw ? normalizeSetCode(qRaw) : null;

  let startedCount = 0;
  let completedCount = 0;

  const enriched = state.allSets.map((set) => {
    const stats = getCatalogSetStats(set);
    if (stats.isStarted) startedCount += 1;
    if (stats.isCompleted) completedCount += 1;
    return { set, stats };
  });

  let list = enriched;

  if (qRaw) {
    list = list.filter(({ set }) => {
      const name = String(set.set_name || '').toLowerCase();
      const code = String(set.set_code || '').toLowerCase();
      if (name.includes(qLower) || code.includes(qLower)) return true;
      if (norm) {
        const codeUp = String(set.set_code || '').toUpperCase();
        if (
          codeUp === norm.prefix ||
          codeUp === norm.mappedPrefix ||
          codeUp.startsWith(norm.prefix) ||
          codeUp.startsWith(norm.mappedPrefix)
        ) {
          return true;
        }
      }
      return false;
    });
  }

  if (state.catalogFilter === 'started') {
    list = list.filter(({ stats }) => stats.isStarted);
  } else if (state.catalogFilter === 'completed') {
    list = list.filter(({ stats }) => stats.isCompleted);
  }

  list.sort((a, b) => {
    switch (state.catalogSort) {
      case 'oldest': {
        const da = a.set.tcg_date || '9999-99-99';
        const db = b.set.tcg_date || '9999-99-99';
        return da.localeCompare(db);
      }
      case 'completion':
        return (
          b.stats.pctUnique - a.stats.pctUnique ||
          b.stats.ownedUnique - a.stats.ownedUnique ||
          String(a.set.set_name || '').localeCompare(String(b.set.set_name || ''), 'it')
        );
      case 'owned':
        return (
          b.stats.ownedUnique - a.stats.ownedUnique ||
          b.stats.estimatedValueEur - a.stats.estimatedValueEur ||
          String(a.set.set_name || '').localeCompare(String(b.set.set_name || ''), 'it')
        );
      case 'name':
        return String(a.set.set_name || '').localeCompare(String(b.set.set_name || ''), 'it');
      case 'newest':
      default: {
        const da = a.set.tcg_date || '0000-00-00';
        const db = b.set.tcg_date || '0000-00-00';
        return db.localeCompare(da);
      }
    }
  });

  return {
    items: list,
    totalSets: state.allSets.length,
    startedCount,
    completedCount,
    aliasHint:
      norm && norm.mappedPrefix !== norm.prefix
        ? `Codice italiano "${norm.prefix}" → espansione "${norm.mappedPrefix}"`
        : null,
  };
}

function renderCatalogView() {
  if (!state.rootEl) return;

  const { items, totalSets, startedCount, completedCount, aliasHint } = getFilteredSortedSets();
  const visibleItems = items.slice(0, state.catalogLimit);
  const remaining = Math.max(0, items.length - visibleItems.length);

  state.rootEl.innerHTML = `
    <div class="exp-shell">
      <div class="exp-hero">
        <div>
          <h2 class="exp-title">Espansioni Yu-Gi-Oh!</h2>
          <p class="exp-subtitle">
            Sfoglia tutti i set e segna le carte che possiedi o che ti mancano.
          </p>
        </div>
        <button type="button" class="btn btn-ghost btn-sm" data-action="refresh-sets" title="Aggiorna elenco espansioni">
          ↻ Aggiorna Set
        </button>
      </div>

      <div class="exp-controls-row">
        <div class="search-bar-wrap">
          <input
            type="search"
            class="input exp-search-input"
            id="exp-catalog-search"
            placeholder="Cerca espansione o codice (es. LOB, LDD, RA01, INFO, MP24)..."
            value="${escapeHtml(state.catalogQuery)}"
            autocomplete="off"
            spellcheck="false"
          />
          ${
            state.catalogQuery
              ? `<button type="button" class="exp-clear-btn" data-action="clear-catalog-search" aria-label="Cancella ricerca">✕</button>`
              : ''
          }
        </div>
        <select class="select" id="exp-catalog-sort" aria-label="Ordina espansioni">
          <option value="newest" ${state.catalogSort === 'newest' ? 'selected' : ''}>Più recenti</option>
          <option value="oldest" ${state.catalogSort === 'oldest' ? 'selected' : ''}>Meno recenti (Vintage)</option>
          <option value="completion" ${state.catalogSort === 'completion' ? 'selected' : ''}>% Completamento</option>
          <option value="owned" ${state.catalogSort === 'owned' ? 'selected' : ''}>Carte possedute</option>
          <option value="name" ${state.catalogSort === 'name' ? 'selected' : ''}>Nome A–Z</option>
        </select>
      </div>

      ${aliasHint ? `<div class="exp-alias-hint">💡 ${escapeHtml(aliasHint)}</div>` : ''}

      <div class="pill-group" role="tablist" aria-label="Filtra espansioni">
        <button type="button" class="pill ${state.catalogFilter === 'all' ? 'active' : ''}" data-catalog-filter="all">
          Tutte (${totalSets})
        </button>
        <button type="button" class="pill ${state.catalogFilter === 'started' ? 'active' : ''}" data-catalog-filter="started">
          In Collezione (${startedCount})
        </button>
        <button type="button" class="pill ${state.catalogFilter === 'completed' ? 'active' : ''}" data-catalog-filter="completed">
          Completate 100% (${completedCount})
        </button>
      </div>

      <div id="exp-catalog-content">
        ${
          state.setsLoading && state.allSets.length === 0
            ? renderCatalogSkeletons()
            : state.setsError && state.allSets.length === 0
            ? `<div class="empty-state panel">
                 <h3>Impossibile caricare le espansioni</h3>
                 <p>${escapeHtml(state.setsError)}</p>
                 <button type="button" class="btn btn-primary" data-action="refresh-sets">Riprova</button>
               </div>`
            : visibleItems.length === 0
            ? `<div class="empty-state panel">
                 <h3>Nessuna espansione trovata</h3>
                 <p>${
                   state.catalogFilter === 'started'
                     ? 'Non hai ancora aggiunto carte a nessuna espansione. Apri un set e tocca +1!'
                     : state.catalogFilter === 'completed'
                     ? 'Nessuna espansione completata al 100% per ora — continua la caccia!'
                     : 'Prova con un altro nome o codice set (es. RA01, LOB, LDD, BLTR).'
                 }</p>
                 ${
                   state.catalogFilter !== 'all' || state.catalogQuery
                     ? `<button type="button" class="btn btn-outline btn-sm" data-action="reset-catalog-filters">Mostra tutte le espansioni</button>`
                     : ''
                 }
               </div>`
            : `<div class="exp-catalog-grid">
                 ${visibleItems.map(({ set, stats }) => renderSetCardHtml(set, stats)).join('')}
               </div>
               ${
                 remaining > 0
                   ? `<div class="exp-load-more-wrap">
                        <button type="button" class="btn btn-outline" data-action="load-more-sets">
                          Mostra altre espansioni (${remaining} rimanenti)
                        </button>
                      </div>`
                   : ''
               }`
        }
      </div>
    </div>
  `;
}

function renderCatalogSkeletons() {
  return `<div class="exp-catalog-grid">
    ${Array.from({ length: 12 })
      .map(() => `<div class="skeleton" style="height:126px;border-radius:14px;"></div>`)
      .join('')}
  </div>`;
}

function renderSetCardHtml(set, stats) {
  const classes = ['exp-set-card'];
  if (stats.isCompleted) classes.push('is-completed');
  else if (stats.isStarted) classes.push('is-started');

  return `
    <button
      type="button"
      class="${classes.join(' ')}"
      data-open-set="${escapeHtml(set.set_name)}"
    >
      <div class="exp-set-top">
        <span class="exp-code-badge">${escapeHtml(set.set_code || 'SET')}</span>
        <span class="exp-date-meta">${escapeHtml(formatDateIt(set.tcg_date))}</span>
      </div>
      <div class="exp-set-name">${escapeHtml(set.set_name)}</div>
      <div class="exp-set-metrics">
        <span data-set-count>
          <span class="exp-pct-label">${stats.ownedUnique} / ${stats.totalUnique}</span> carte (${stats.pctUnique}%)
        </span>
        <span data-set-value>
          ${
            stats.estimatedValueEur > 0
              ? `<span class="exp-value-pill">${escapeHtml(formatEur(stats.estimatedValueEur))}</span>`
              : ''
          }
        </span>
      </div>
      <div class="progress-track">
        <div class="progress-fill" data-set-bar style="width: ${stats.pctUnique}%"></div>
      </div>
    </button>
  `;
}

function patchCatalogInPlace() {
  if (!state.rootEl || state.mode !== 'catalog') return;

  if (state.catalogFilter !== 'all') {
    const savedY = window.scrollY || 0;
    renderCatalogView();
    requestAnimationFrame(() => {
      window.scrollTo({ top: savedY, behavior: 'instant' });
    });
    return;
  }

  // Update pill counters
  let startedCount = 0;
  let completedCount = 0;
  for (const set of state.allSets) {
    const s = getCatalogSetStats(set);
    if (s.isStarted) startedCount += 1;
    if (s.isCompleted) completedCount += 1;
  }

  const startedPill = state.rootEl.querySelector('[data-catalog-filter="started"]');
  const completedPill = state.rootEl.querySelector('[data-catalog-filter="completed"]');
  if (startedPill) startedPill.textContent = `In Collezione (${startedCount})`;
  if (completedPill) completedPill.textContent = `Completate 100% (${completedCount})`;

  // Patch each visible set card without resetting scroll
  const cards = state.rootEl.querySelectorAll('.exp-set-card[data-open-set]');
  const setMap = new Map(state.allSets.map((s) => [s.set_name, s]));
  for (const el of cards) {
    const setName = el.getAttribute('data-open-set');
    const set = setMap.get(setName);
    if (!set) continue;
    const stats = getCatalogSetStats(set);
    el.classList.toggle('is-completed', stats.isCompleted);
    el.classList.toggle('is-started', !stats.isCompleted && stats.isStarted);
    const countEl = el.querySelector('[data-set-count]');
    if (countEl) {
      countEl.innerHTML = `<span class="exp-pct-label">${stats.ownedUnique} / ${stats.totalUnique}</span> carte (${stats.pctUnique}%)`;
    }
    const valEl = el.querySelector('[data-set-value]');
    if (valEl) {
      valEl.innerHTML =
        stats.estimatedValueEur > 0
          ? `<span class="exp-value-pill">${escapeHtml(formatEur(stats.estimatedValueEur))}</span>`
          : '';
    }
    const barEl = el.querySelector('[data-set-bar]');
    if (barEl) barEl.style.width = `${stats.pctUnique}%`;
  }
}

/* ---------------- Detail View (Checklist) ---------------- */

function getCardStatusMetrics(card, setName) {
  const { prints, activePrint } = getActivePrintForCard(card, setName);
  const totalInSet = getCardSetTotalQty(setName, card);

  if (state.rarityFilter !== 'all') {
    const matchingPrints = prints.filter(
      (p) => String(p.set_rarity || 'Common') === state.rarityFilter
    );
    const qty = matchingPrints.reduce((acc, p) => acc + getPrintQty(setName, card.id, p), 0);
    return {
      isOwned: qty > 0,
      isMissing: qty === 0,
      isDuplicate: qty >= 2,
      activeQty: getPrintQty(setName, card.id, activePrint),
      totalInSet: qty,
    };
  }

  if (state.countMode === 'master' && prints.length > 1) {
    const ownedPrintsCount = prints.filter((p) => getPrintQty(setName, card.id, p) > 0).length;
    const anyDuplicate = prints.some((p) => getPrintQty(setName, card.id, p) >= 2) || totalInSet >= 2;
    return {
      isOwned: ownedPrintsCount > 0,
      isMissing: ownedPrintsCount < prints.length,
      isDuplicate: anyDuplicate,
      activeQty: getPrintQty(setName, card.id, activePrint),
      totalInSet,
    };
  }

  return {
    isOwned: totalInSet > 0,
    isMissing: totalInSet === 0,
    isDuplicate: totalInSet >= 2,
    activeQty: getPrintQty(setName, card.id, activePrint),
    totalInSet,
  };
}

function getSetRarities(cards, setName) {
  const map = new Map();
  for (const card of cards) {
    const prints = getCardPrintsForSet(card, setName);
    for (const p of prints) {
      const r = String(p.set_rarity || 'Common');
      map.set(r, (map.get(r) || 0) + 1);
    }
  }
  return Array.from(map.entries())
    .map(([rarity, count]) => ({
      rarity,
      count,
      info: getRarityInfo(rarity),
    }))
    .sort((a, b) => b.info.tier - a.info.tier || a.rarity.localeCompare(b.rarity, 'it'));
}

function getFilteredSortedDetailCards() {
  const setName = state.currentSet?.set_name || '';
  const qRaw = state.detailQuery.trim();
  const qLower = qRaw.toLowerCase();
  const qNorm = qRaw ? normalizeSetCode(qRaw) : null;

  // Step 1: apply rarity + text search first so status pill counts reflect current rarity/search
  const baseMatched = [];
  for (const card of state.setCards) {
    const prints = getCardPrintsForSet(card, setName);

    if (state.rarityFilter !== 'all') {
      const hasRarity = prints.some((p) => String(p.set_rarity || 'Common') === state.rarityFilter);
      if (!hasRarity) continue;
    }

    if (qRaw) {
      const nameIt = getCardDisplayName(card).toLowerCase();
      const nameEn = getCardEnglishName(card).toLowerCase();
      const idStr = String(card.id || '');
      const codesMatch = prints.some((p) => {
        const c = String(p.set_code || '').toLowerCase();
        if (c.includes(qLower)) return true;
        if (qNorm && qNorm.number && c.includes(qNorm.number.toLowerCase())) return true;
        return false;
      });
      if (
        !nameIt.includes(qLower) &&
        !nameEn.includes(qLower) &&
        !idStr.includes(qLower) &&
        !codesMatch
      ) {
        continue;
      }
    }

    baseMatched.push(card);
  }

  let ownedCount = 0;
  let missingCount = 0;
  let dupCount = 0;
  const filtered = [];

  for (const card of baseMatched) {
    const metrics = getCardStatusMetrics(card, setName);
    if (metrics.isOwned) ownedCount += 1;
    if (metrics.isMissing) missingCount += 1;
    if (metrics.isDuplicate) dupCount += 1;

    if (state.statusFilter === 'owned' && !metrics.isOwned) continue;
    if (state.statusFilter === 'missing' && !metrics.isMissing) continue;
    if (state.statusFilter === 'duplicates' && !metrics.isDuplicate) continue;

    filtered.push(card);
  }

  filtered.sort((a, b) => {
    const pa = getActivePrintForCard(a, setName).activePrint;
    const pb = getActivePrintForCard(b, setName).activePrint;
    switch (state.detailSort) {
      case 'price_desc':
        return getCardPriceEur(b, pb) - getCardPriceEur(a, pa);
      case 'rarity_desc': {
        const ra = Math.max(
          ...getCardPrintsForSet(a, setName).map((p) => getRarityInfo(p.set_rarity).tier)
        );
        const rb = Math.max(
          ...getCardPrintsForSet(b, setName).map((p) => getRarityInfo(p.set_rarity).tier)
        );
        return rb - ra || getCardPriceEur(b, pb) - getCardPriceEur(a, pa);
      }
      case 'name_asc':
        return getCardDisplayName(a).localeCompare(getCardDisplayName(b), 'it');
      case 'set_number':
      default:
        return (
          extractSetNumberSortKey(pa?.set_code) - extractSetNumberSortKey(pb?.set_code) ||
          getCardDisplayName(a).localeCompare(getCardDisplayName(b), 'it')
        );
    }
  });

  return {
    cards: filtered,
    counts: {
      all: baseMatched.length,
      owned: ownedCount,
      missing: missingCount,
      duplicates: dupCount,
    },
  };
}

function buildMissingExportText(format = 'cardmarket', respectRarityFilter = false) {
  const setName = state.currentSet?.set_name || '';
  const lines = [];

  for (const card of state.setCards) {
    const prints = getCardPrintsForSet(card, setName);
    const filteredPrints =
      respectRarityFilter && state.rarityFilter !== 'all'
        ? prints.filter((p) => String(p.set_rarity || 'Common') === state.rarityFilter)
        : prints;
    if (filteredPrints.length === 0) continue;

    const enName = getCardEnglishName(card);
    const itName = getCardDisplayName(card);

    if (state.countMode === 'master') {
      for (const p of filteredPrints) {
        if (getPrintQty(setName, card.id, p) === 0) {
          const code = p.set_code || state.currentSet?.set_code || '';
          const rarity = p.set_rarity || 'Common';
          if (format === 'cardmarket') {
            lines.push(`1x ${enName}${code ? ` (${code})` : ''}`);
          } else {
            lines.push(`• [${code || 'N/D'}] ${itName} — ${rarity}`);
          }
        }
      }
    } else {
      const ownedQty = respectRarityFilter && state.rarityFilter !== 'all'
        ? filteredPrints.reduce((sum, p) => sum + getPrintQty(setName, card.id, p), 0)
        : getCardSetTotalQty(setName, card);
      if (ownedQty === 0) {
        const primary = filteredPrints[0];
        const code = primary?.set_code || state.currentSet?.set_code || '';
        const rarity = primary?.set_rarity || 'Common';
        if (format === 'cardmarket') {
          lines.push(`1x ${enName}${code ? ` (${code})` : ''}`);
        } else {
          lines.push(`• [${code || 'N/D'}] ${itName} (${rarity})`);
        }
      }
    }
  }

  return { count: lines.length, text: lines.join('\n') };
}

function renderDetailView() {
  if (!state.rootEl || !state.currentSet) return;

  const set = state.currentSet;
  const prog = computeDetailProgress();
  const isMaster = state.countMode === 'master';
  const activeOwned = isMaster ? prog.ownedPrints : prog.ownedUnique;
  const activeTotal = isMaster ? prog.totalPrints : prog.totalUnique;
  const activePct = isMaster ? prog.pctPrints : prog.pctUnique;
  const missingTotal = Math.max(0, activeTotal - activeOwned);
  const rarities = getSetRarities(state.setCards, set.set_name);
  const { cards, counts } = getFilteredSortedDetailCards();
  const hasMultipleRarities = prog.totalPrints > prog.totalUnique;

  state.rootEl.innerHTML = `
    <div class="exp-shell">
      <div class="exp-detail-sticky" id="exp-detail-header">
        <div class="exp-detail-topbar">
          <button type="button" class="btn btn-ghost btn-sm" data-action="back-to-catalog">
            ← Espansioni
          </button>
          <div class="exp-detail-title-group">
            <span class="exp-code-badge">${escapeHtml(set.set_code || 'SET')}</span>
            <div style="min-width:0;">
              <h2 class="exp-detail-heading" title="${escapeHtml(set.set_name)}">${escapeHtml(set.set_name)}</h2>
              <div class="exp-detail-sub">
                <span>${escapeHtml(formatDateIt(set.tcg_date))}</span>
                <span data-header-value>
                  ${
                    prog.estimatedValueEur > 0
                      ? `<strong style="color:var(--emerald,#34d399);">${escapeHtml(formatEur(prog.estimatedValueEur))}</strong>`
                      : '<span>Valore: € 0,00</span>'
                  }
                </span>
              </div>
            </div>
          </div>
          <button
            type="button"
            class="btn btn-outline btn-sm"
            data-action="open-missing-modal"
            ${missingTotal === 0 ? 'disabled' : ''}
            title="Copia lista carte mancanti per Cardmarket"
          >
            📋 Mancanti (<span data-header-missing-btn>${missingTotal}</span>)
          </button>
        </div>

        <div class="exp-progress-row">
          <div class="exp-progress-main">
            <div class="exp-progress-numbers">
              <span class="exp-progress-big" data-header-progress-text>
                ${activeOwned} / ${activeTotal} ${isMaster ? 'stampe (Master)' : 'carte uniche'}
              </span>
              <span class="exp-pct-label" data-header-pct>${activePct}%</span>
            </div>
            <div class="progress-track exp-progress-track-lg">
              <div class="progress-fill" data-header-bar style="width:${activePct}%"></div>
            </div>
          </div>

          ${
            hasMultipleRarities || state.countMode === 'master'
              ? `<div class="pill-group" role="group" aria-label="Modalità conteggio set">
                   <button type="button" class="pill ${!isMaster ? 'active' : ''}" data-count-mode="unique">
                     Uniche (${prog.ownedUnique}/${prog.totalUnique})
                   </button>
                   <button type="button" class="pill ${isMaster ? 'active' : ''}" data-count-mode="master">
                     Master (${prog.ownedPrints}/${prog.totalPrints})
                   </button>
                 </div>`
              : ''
          }
        </div>
      </div>

      <!-- Rapid Binder Mode Switch -->
      <div class="exp-rapid-bar ${state.rapidBinderMode ? 'is-active' : ''}" id="exp-rapid-bar">
        <button
          type="button"
          class="exp-switch-btn"
          data-action="toggle-rapid-mode"
          aria-pressed="${state.rapidBinderMode ? 'true' : 'false'}"
        >
          <span class="exp-switch-track"><span class="exp-switch-thumb"></span></span>
          <span>⚡ Modalità Raccoglitore Rapida (1-Tap)</span>
        </button>
        <span class="exp-rapid-hint">
          ${
            state.rapidBinderMode
              ? 'Tocca l’immagine: segna Ce l’ho / rimuovi al volo. Tocca ⓘ per i dettagli.'
              : 'Tocca la carta per i dettagli completi o usa − / + qui sotto.'
          }
        </span>
      </div>

      <!-- Status Pills -->
      <div class="exp-status-pills pill-group" role="tablist" aria-label="Filtra per stato possesso">
        <button type="button" class="pill ${state.statusFilter === 'all' ? 'active' : ''}" data-status-filter="all">
          Tutte (<span data-count-all>${counts.all}</span>)
        </button>
        <button type="button" class="pill ${state.statusFilter === 'owned' ? 'active' : ''}" data-status-filter="owned">
          Ce l'ho ✓ (<span data-count-owned>${counts.owned}</span>)
        </button>
        <button type="button" class="pill ${state.statusFilter === 'missing' ? 'active' : ''}" data-status-filter="missing">
          Mancanti ✗ (<span data-count-missing>${counts.missing}</span>)
        </button>
        <button type="button" class="pill ${state.statusFilter === 'duplicates' ? 'active' : ''}" data-status-filter="duplicates">
          Doppie 2x+ (<span data-count-duplicates>${counts.duplicates}</span>)
        </button>
      </div>

      <!-- Dynamic Rarity Chips -->
      ${
        rarities.length > 1
          ? `<div class="exp-rarity-chips" aria-label="Filtra per rarità">
               <button type="button" class="chip ${state.rarityFilter === 'all' ? 'active' : ''}" data-rarity-filter="all">
                 Tutte le rarità
               </button>
               ${rarities
                 .map(
                   ({ rarity, count, info }) => `
                     <button
                       type="button"
                       class="chip ${state.rarityFilter === rarity ? 'active' : ''}"
                       data-rarity-filter="${escapeHtml(rarity)}"
                     >
                       <span class="rarity-badge ${escapeHtml(info.css)}" style="margin-right:4px;">${escapeHtml(info.short)}</span>
                       ${escapeHtml(rarity)} (${count})
                     </button>
                   `
                 )
                 .join('')}
             </div>`
          : ''
      }

      <!-- Search, Sort & Mobile Grid Toggle -->
      <div class="exp-controls-row">
        <div class="search-bar-wrap">
          <input
            type="search"
            class="input exp-search-input"
            id="exp-detail-search"
            placeholder="Cerca carta nel set (nome IT/EN o numero es. 008)..."
            value="${escapeHtml(state.detailQuery)}"
            autocomplete="off"
            spellcheck="false"
          />
          ${
            state.detailQuery
              ? `<button type="button" class="exp-clear-btn" data-action="clear-detail-search" aria-label="Cancella ricerca">✕</button>`
              : ''
          }
        </div>
        <select class="select" id="exp-detail-sort" aria-label="Ordina carte">
          <option value="set_number" ${state.detailSort === 'set_number' ? 'selected' : ''}>Numero Set ↑</option>
          <option value="price_desc" ${state.detailSort === 'price_desc' ? 'selected' : ''}>Prezzo € ↓</option>
          <option value="rarity_desc" ${state.detailSort === 'rarity_desc' ? 'selected' : ''}>Rarità ↓</option>
          <option value="name_asc" ${state.detailSort === 'name_asc' ? 'selected' : ''}>Nome A–Z</option>
        </select>
        <button
          type="button"
          class="btn btn-outline btn-sm"
          data-action="toggle-grid-cols"
          title="Cambia colonne griglia su mobile"
        >
          ${state.gridColsMobile === 3 ? '⊞ 3 Col' : '⊟ 2 Col'}
        </button>
      </div>

      <!-- Cards Grid -->
      <div id="exp-detail-grid-wrap">
        ${
          state.setCardsLoading
            ? renderDetailSkeletons()
            : state.setCardsError
            ? `<div class="empty-state panel">
                 <h3>Errore nel caricamento del set</h3>
                 <p>${escapeHtml(state.setCardsError)}</p>
                 <button type="button" class="btn btn-primary" data-action="retry-load-set">Riprova</button>
               </div>`
            : cards.length === 0
            ? `<div class="empty-state panel">
                 <h3>Nessuna carta trovata</h3>
                 <p>${
                   state.statusFilter === 'missing' && counts.all > 0
                     ? 'Complimenti! Hai completato tutte le carte per questo filtro!'
                     : 'Prova a cambiare filtro di stato, rarità o testo di ricerca.'
                 }</p>
                 <button type="button" class="btn btn-outline btn-sm" data-action="reset-detail-filters">
                   Reimposta filtri
                 </button>
               </div>`
            : `<div class="card-grid exp-card-grid ${state.gridColsMobile === 3 ? 'exp-cols-mobile-3' : ''}">
                 ${cards.map((card) => renderCardTileHtml(card, set.set_name)).join('')}
               </div>`
        }
      </div>

      ${state.missingModal.open ? renderMissingModalHtml() : ''}
    </div>
  `;
}

function renderDetailSkeletons() {
  return `<div class="card-grid exp-card-grid ${state.gridColsMobile === 3 ? 'exp-cols-mobile-3' : ''}">
    ${Array.from({ length: 12 })
      .map(() => `<div class="skeleton" style="aspect-ratio:59/105;border-radius:12px;"></div>`)
      .join('')}
  </div>`;
}

function renderCardTileHtml(card, setName) {
  const { prints, activeIndex, activePrint } = getActivePrintForCard(card, setName);
  const activeQty = getPrintQty(setName, card.id, activePrint);
  const totalSetQty = getCardSetTotalQty(setName, card);
  const isOwned = activeQty > 0 || (prints.length > 1 && state.rarityFilter === 'all' && totalSetQty > 0);
  const rarityInfo = getRarityInfo(activePrint?.set_rarity || 'Common');
  const priceEur = getCardPriceEur(card, activePrint);
  const displayName = getCardDisplayName(card);
  const imgUrl = getCardImageUrl(card.id, 'small', true);
  const directUrl = getDirectCardImageUrl(card.id, 'small');
  const ownedVariantsCount =
    prints.length > 1 ? prints.filter((p) => getPrintQty(setName, card.id, p) > 0).length : 0;

  return `
    <article
      class="ygo-tile exp-tile ${isOwned ? 'is-owned' : 'is-missing'}"
      data-card-id="${escapeHtml(String(card.id))}"
    >
      <div class="exp-tile-media" data-action="card-primary-tap" data-card-id="${escapeHtml(String(card.id))}">
        <img
          src="${escapeHtml(imgUrl)}"
          data-fallback-src="${escapeHtml(directUrl)}"
          alt="${escapeHtml(displayName)}"
          loading="lazy"
          decoding="async"
          onerror="if(!this.dataset.fb){this.dataset.fb='1';this.src=this.dataset.fallbackSrc;}"
        />
        <span class="exp-tile-owned-flag" data-tile-flag>
          ${
            activeQty > 0
              ? `✓ ${activeQty}x`
              : totalSetQty > 0
              ? `✓ ${ownedVariantsCount}/${prints.length}`
              : 'Mancante'
          }
        </span>
        <button
          type="button"
          class="exp-tile-info-btn"
          data-action="open-card-detail"
          data-card-id="${escapeHtml(String(card.id))}"
          aria-label="Apri dettagli carta"
          title="Dettagli carta"
        >
          ⓘ
        </button>
      </div>

      <div class="exp-tile-body">
        <div
          class="exp-tile-name"
          data-action="open-card-detail"
          data-card-id="${escapeHtml(String(card.id))}"
          title="${escapeHtml(displayName)}"
        >
          ${escapeHtml(displayName)}
        </div>

        <div class="exp-tile-meta">
          <span class="exp-tile-code" data-tile-code>${escapeHtml(activePrint?.set_code || '')}</span>
          <span class="exp-tile-price" data-tile-price>
            ${priceEur > 0 ? escapeHtml(formatEur(priceEur)) : '—'}
          </span>
        </div>

        ${
          prints.length > 1
            ? `<div class="exp-variants-row" data-tile-variants>
                 ${prints
                   .map((p, idx) => {
                     const pInfo = getRarityInfo(p.set_rarity);
                     const pQty = getPrintQty(setName, card.id, p);
                     return `
                       <button
                         type="button"
                         class="exp-variant-pill ${idx === activeIndex ? 'is-selected' : ''} ${pQty > 0 ? 'has-qty' : ''}"
                         data-action="select-print"
                         data-card-id="${escapeHtml(String(card.id))}"
                         data-print-index="${idx}"
                         title="${escapeHtml(p.set_rarity || 'Common')} (${pQty}x)"
                       >
                         ${escapeHtml(pInfo.short)}${pQty > 1 ? `×${pQty}` : ''}
                       </button>
                     `;
                   })
                   .join('')}
               </div>`
            : `<div class="exp-variants-row">
                 <span class="rarity-badge ${escapeHtml(rarityInfo.css)}">${escapeHtml(rarityInfo.short)}</span>
                 <span style="font-size:0.68rem;color:var(--text-muted,#7f8aa3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">
                   ${escapeHtml(activePrint?.set_rarity || 'Common')}
                 </span>
               </div>`
        }

        <div class="exp-tile-footer">
          <div class="qty-stepper">
            <button
              type="button"
              class="qty-btn"
              data-action="qty-dec"
              data-card-id="${escapeHtml(String(card.id))}"
              ${activeQty <= 0 ? 'disabled' : ''}
              aria-label="Rimuovi 1 copia"
            >−</button>
            <span class="qty-badge" data-tile-qty>${activeQty}</span>
            <button
              type="button"
              class="qty-btn"
              data-action="qty-inc"
              data-card-id="${escapeHtml(String(card.id))}"
              aria-label="Aggiungi 1 copia"
            >+</button>
          </div>
        </div>
      </div>
    </article>
  `;
}

function renderMissingModalHtml() {
  const { format, respectRarityFilter } = state.missingModal;
  const { count, text } = buildMissingExportText(format, respectRarityFilter);

  return `
    <div class="modal-backdrop" data-action="close-missing-modal-backdrop">
      <div class="modal-sheet" role="dialog" aria-modal="true" aria-label="Lista carte mancanti">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:10px;">
          <div>
            <h3 style="margin:0;font-size:1.05rem;">Lista Mancanti — ${escapeHtml(state.currentSet?.set_name || '')}</h3>
            <p style="margin:2px 0 0;font-size:0.8rem;color:var(--text-secondary,#a2acc2);">
              ${count} ${count === 1 ? 'carta mancante' : 'carte mancanti'} (${state.countMode === 'master' ? 'Master Set' : 'Carte Uniche'})
            </p>
          </div>
          <button type="button" class="btn btn-ghost btn-icon" data-action="close-missing-modal" aria-label="Chiudi">✕</button>
        </div>

        <div class="exp-controls-row" style="margin-bottom:10px;">
          <div class="pill-group">
            <button type="button" class="pill ${format === 'cardmarket' ? 'active' : ''}" data-missing-format="cardmarket">
              Cardmarket Wizard
            </button>
            <button type="button" class="pill ${format === 'notes' ? 'active' : ''}" data-missing-format="notes">
              Note iPhone
            </button>
          </div>
          ${
            state.rarityFilter !== 'all'
              ? `<button type="button" class="chip ${respectRarityFilter ? 'active' : ''}" data-action="toggle-missing-rarity-scope">
                   Solo ${escapeHtml(state.rarityFilter)}
                 </button>`
              : ''
          }
        </div>

        <textarea
          class="exp-missing-textarea"
          id="exp-missing-output"
          readonly
        >${escapeHtml(text || 'Nessuna carta mancante!')}</textarea>

        <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:12px;flex-wrap:wrap;">
          <button type="button" class="btn btn-outline btn-sm" data-action="download-missing-txt" ${count === 0 ? 'disabled' : ''}>
            ⬇ Scarica .txt
          </button>
          <button type="button" class="btn btn-primary btn-sm" data-action="copy-missing-list" ${count === 0 ? 'disabled' : ''}>
            📋 Copia negli Appunti
          </button>
        </div>
      </div>
    </div>
  `;
}

/**
 * Updates header progress, pill counters, and every visible card tile IN PLACE
 * when COLLECTION_UPDATED fires — preserving scroll position completely!
 */
function patchDetailInPlace() {
  if (!state.rootEl || state.mode !== 'detail' || !state.currentSet) return;
  const setName = state.currentSet.set_name;
  const prog = computeDetailProgress();
  const isMaster = state.countMode === 'master';
  const activeOwned = isMaster ? prog.ownedPrints : prog.ownedUnique;
  const activeTotal = isMaster ? prog.totalPrints : prog.totalUnique;
  const activePct = isMaster ? prog.pctPrints : prog.pctUnique;
  const missingTotal = Math.max(0, activeTotal - activeOwned);

  const progressText = state.rootEl.querySelector('[data-header-progress-text]');
  if (progressText) {
    progressText.textContent = `${activeOwned} / ${activeTotal} ${isMaster ? 'stampe (Master)' : 'carte uniche'}`;
  }
  const pctEl = state.rootEl.querySelector('[data-header-pct]');
  if (pctEl) pctEl.textContent = `${activePct}%`;
  const barEl = state.rootEl.querySelector('[data-header-bar]');
  if (barEl) barEl.style.width = `${activePct}%`;
  const valEl = state.rootEl.querySelector('[data-header-value]');
  if (valEl) {
    valEl.innerHTML =
      prog.estimatedValueEur > 0
        ? `<strong style="color:var(--emerald,#34d399);">${escapeHtml(formatEur(prog.estimatedValueEur))}</strong>`
        : '<span>Valore: € 0,00</span>';
  }
  const missingBtnCount = state.rootEl.querySelector('[data-header-missing-btn]');
  if (missingBtnCount) {
    missingBtnCount.textContent = String(missingTotal);
    const btn = missingBtnCount.closest('button');
    if (btn) btn.disabled = missingTotal === 0;
  }

  const uniqueModeBtn = state.rootEl.querySelector('[data-count-mode="unique"]');
  if (uniqueModeBtn) uniqueModeBtn.textContent = `Uniche (${prog.ownedUnique}/${prog.totalUnique})`;
  const masterModeBtn = state.rootEl.querySelector('[data-count-mode="master"]');
  if (masterModeBtn) masterModeBtn.textContent = `Master (${prog.ownedPrints}/${prog.totalPrints})`;

  // Update status pill counts
  const { counts } = getFilteredSortedDetailCards();
  const mapCounts = [
    ['[data-count-all]', counts.all],
    ['[data-count-owned]', counts.owned],
    ['[data-count-missing]', counts.missing],
    ['[data-count-duplicates]', counts.duplicates],
  ];
  for (const [selector, val] of mapCounts) {
    const el = state.rootEl.querySelector(selector);
    if (el) el.textContent = String(val);
  }

  // Patch each visible tile without touching scroll
  const cardById = new Map(state.setCards.map((c) => [String(c.id), c]));
  const tiles = state.rootEl.querySelectorAll('.exp-tile[data-card-id]');
  for (const tile of tiles) {
    const cardId = tile.getAttribute('data-card-id');
    const card = cardById.get(cardId);
    if (!card) continue;
    patchSingleTile(tile, card, setName);
  }
}

function patchSingleTile(tile, card, setName) {
  const { prints, activeIndex, activePrint } = getActivePrintForCard(card, setName);
  const activeQty = getPrintQty(setName, card.id, activePrint);
  const totalSetQty = getCardSetTotalQty(setName, card);
  const isOwned = activeQty > 0 || (prints.length > 1 && state.rarityFilter === 'all' && totalSetQty > 0);
  const ownedVariantsCount =
    prints.length > 1 ? prints.filter((p) => getPrintQty(setName, card.id, p) > 0).length : 0;

  tile.classList.toggle('is-owned', isOwned);
  tile.classList.toggle('is-missing', !isOwned);

  const flagEl = tile.querySelector('[data-tile-flag]');
  if (flagEl) {
    flagEl.textContent =
      activeQty > 0
        ? `✓ ${activeQty}x`
        : totalSetQty > 0
        ? `✓ ${ownedVariantsCount}/${prints.length}`
        : 'Mancante';
  }

  const codeEl = tile.querySelector('[data-tile-code]');
  if (codeEl) codeEl.textContent = activePrint?.set_code || '';

  const priceEl = tile.querySelector('[data-tile-price]');
  if (priceEl) {
    const pEur = getCardPriceEur(card, activePrint);
    priceEl.textContent = pEur > 0 ? formatEur(pEur) : '—';
  }

  const qtyEl = tile.querySelector('[data-tile-qty]');
  if (qtyEl) qtyEl.textContent = String(activeQty);

  const decBtn = tile.querySelector('[data-action="qty-dec"]');
  if (decBtn) decBtn.disabled = activeQty <= 0;

  const variantsWrap = tile.querySelector('[data-tile-variants]');
  if (variantsWrap && prints.length > 1) {
    variantsWrap.innerHTML = prints
      .map((p, idx) => {
        const pInfo = getRarityInfo(p.set_rarity);
        const pQty = getPrintQty(setName, card.id, p);
        return `
          <button
            type="button"
            class="exp-variant-pill ${idx === activeIndex ? 'is-selected' : ''} ${pQty > 0 ? 'has-qty' : ''}"
            data-action="select-print"
            data-card-id="${escapeHtml(String(card.id))}"
            data-print-index="${idx}"
            title="${escapeHtml(p.set_rarity || 'Common')} (${pQty}x)"
          >
            ${escapeHtml(pInfo.short)}${pQty > 1 ? `×${pQty}` : ''}
          </button>
        `;
      })
      .join('');
  }
}

/* ---------------- Actions & Data Loading ---------------- */

async function loadSets(forceRefresh = false) {
  state.setsLoading = true;
  state.setsError = null;
  if (state.mode === 'catalog') renderCatalogView();

  try {
    const sets = await api.getSets({ forceRefresh });
    state.allSets = Array.isArray(sets) ? sets : [];
    // Enrich currentSet metadata if opened directly before catalog loaded
    if (state.currentSet) {
      const found = state.allSets.find(
        (s) => s.set_name.toLowerCase() === state.currentSet.set_name.toLowerCase()
      );
      if (found) state.currentSet = found;
    }
  } catch (err) {
    state.setsError = err?.message || 'Errore di rete nel recupero delle espansioni.';
  } finally {
    state.setsLoading = false;
    if (state.mode === 'catalog') renderCatalogView();
  }
}

async function loadCurrentSetCards() {
  if (!state.currentSet) return;
  const token = ++state.loadToken;
  state.setCardsLoading = true;
  state.setCardsError = null;
  state.setCards = [];
  renderDetailView();

  try {
    const cards = await api.getSetCards(state.currentSet.set_name);
    if (token !== state.loadToken) return;
    state.setCards = Array.isArray(cards) ? cards : [];
    // Fill set_code if missing on synthetic set descriptor
    if (!state.currentSet.set_code && state.setCards.length > 0) {
      const firstCode = state.setCards[0]?.setEntry?.set_code || state.setCards[0]?.setPrints?.[0]?.set_code || '';
      const norm = normalizeSetCode(firstCode);
      if (norm?.prefix) {
        state.currentSet = { ...state.currentSet, set_code: norm.prefix };
      }
    }
  } catch (err) {
    if (token !== state.loadToken) return;
    state.setCardsError = err?.message || 'Impossibile caricare le carte di questa espansione.';
  } finally {
    if (token === state.loadToken) {
      state.setCardsLoading = false;
      renderDetailView();
    }
  }
}

export async function openExpansionByName(setName) {
  if (!setName) return;
  if (state.mode === 'catalog') {
    state.catalogScrollY = window.scrollY || 0;
  }

  const targetLower = String(setName).trim().toLowerCase();
  const matched = state.allSets.find((s) => String(s.set_name || '').toLowerCase() === targetLower);

  state.currentSet = matched || {
    set_name: String(setName).trim(),
    set_code: '',
    num_of_cards: 0,
    tcg_date: '',
  };
  state.mode = 'detail';
  state.statusFilter = 'all';
  state.rarityFilter = 'all';
  state.detailQuery = '';
  state.selectedPrintIndex = new Map();
  state.missingModal.open = false;

  window.scrollTo({ top: 0, behavior: 'instant' });
  await loadCurrentSetCards();
}

async function handleAdjustPrint(cardId, delta, tileEl = null) {
  if (!state.currentSet) return;
  const card = state.setCards.find((c) => String(c.id) === String(cardId));
  if (!card) return;
  const { activePrint } = getActivePrintForCard(card, state.currentSet.set_name);
  const currentQty = getPrintQty(state.currentSet.set_name, card.id, activePrint);
  if (delta < 0 && currentQty <= 0) return;

  try {
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      navigator.vibrate(12);
    }
    await store.adjustCard({
      card,
      setEntry: activePrint,
      quantityDelta: delta,
      condition: 'NM',
      edition: '1st',
      language: 'IT',
    });
    if (tileEl) {
      tileEl.classList.remove('exp-rapid-flash');
      void tileEl.offsetWidth;
      tileEl.classList.add('exp-rapid-flash');
    }
    const rShort = getRarityInfo(activePrint?.set_rarity).short;
    const name = getCardDisplayName(card);
    if (delta > 0) {
      showToast(`+1 ${name} (${rShort})`, 'success', 1600);
    } else {
      showToast(`−1 ${name} (${rShort})`, 'info', 1500);
    }
  } catch (err) {
    showToast(err?.message || 'Errore durante il salvataggio.', 'error');
  }
}

async function handleRapidTap(cardId, tileEl) {
  if (!state.currentSet) return;
  const card = state.setCards.find((c) => String(c.id) === String(cardId));
  if (!card) return;
  const { activePrint } = getActivePrintForCard(card, state.currentSet.set_name);
  const currentQty = getPrintQty(state.currentSet.set_name, card.id, activePrint);

  // Rapid 1-tap toggle: 0 -> +1, 1 -> -1 (instant undo), >=2 -> +1 (stepper handles decrement)
  const delta = currentQty === 1 ? -1 : 1;
  await handleAdjustPrint(cardId, delta, tileEl);
}

function handleOpenCardDetail(cardId) {
  if (!state.currentSet) return;
  const card = state.setCards.find((c) => String(c.id) === String(cardId));
  if (!card) return;
  const { activePrint } = getActivePrintForCard(card, state.currentSet.set_name);
  openCardModal(card, {
    preferredSetName: state.currentSet.set_name,
    preferredSetCode: activePrint?.set_code || null,
    preferredRarity: activePrint?.set_rarity || null,
  });
}

async function copyTextToClipboard(text) {
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    await navigator.clipboard.writeText(text);
    return;
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  document.execCommand('copy');
  ta.remove();
}

function downloadTextFile(filename, content) {
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/* ---------------- Event Delegation ---------------- */

function bindEvents(containerEl) {
  let searchTimer = null;

  containerEl.addEventListener('input', (e) => {
    const target = e.target;
    if (!(target instanceof HTMLElement)) return;

    if (target.id === 'exp-catalog-search') {
      state.catalogQuery = target.value;
      state.catalogLimit = CATALOG_PAGE_SIZE;
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        const selStart = target.selectionStart;
        const selEnd = target.selectionEnd;
        renderCatalogView();
        const nextInput = containerEl.querySelector('#exp-catalog-search');
        if (nextInput) {
          nextInput.focus();
          if (typeof selStart === 'number') nextInput.setSelectionRange(selStart, selEnd);
        }
      }, 90);
      return;
    }

    if (target.id === 'exp-detail-search') {
      state.detailQuery = target.value;
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        const selStart = target.selectionStart;
        const selEnd = target.selectionEnd;
        renderDetailView();
        const nextInput = containerEl.querySelector('#exp-detail-search');
        if (nextInput) {
          nextInput.focus();
          if (typeof selStart === 'number') nextInput.setSelectionRange(selStart, selEnd);
        }
      }, 90);
    }
  });

  containerEl.addEventListener('change', (e) => {
    const target = e.target;
    if (!(target instanceof HTMLSelectElement)) return;

    if (target.id === 'exp-catalog-sort') {
      state.catalogSort = target.value;
      state.catalogLimit = CATALOG_PAGE_SIZE;
      renderCatalogView();
      return;
    }

    if (target.id === 'exp-detail-sort') {
      state.detailSort = target.value;
      renderDetailView();
    }
  });

  containerEl.addEventListener('click', async (e) => {
    const target = e.target instanceof Element ? e.target : null;
    if (!target) return;

    // 1. Open expansion card in catalog
    const openSetBtn = target.closest('[data-open-set]');
    if (openSetBtn) {
      const setName = openSetBtn.getAttribute('data-open-set');
      if (setName) openExpansionByName(setName);
      return;
    }

    // 2. Catalog filter pills
    const catFilterBtn = target.closest('[data-catalog-filter]');
    if (catFilterBtn) {
      state.catalogFilter = catFilterBtn.getAttribute('data-catalog-filter') || 'all';
      state.catalogLimit = CATALOG_PAGE_SIZE;
      renderCatalogView();
      return;
    }

    // 3. Detail count mode pills
    const countModeBtn = target.closest('[data-count-mode]');
    if (countModeBtn) {
      const next = countModeBtn.getAttribute('data-count-mode') === 'master' ? 'master' : 'unique';
      state.countMode = next;
      writeStoredString(STORAGE_KEYS.COUNT_MODE, next);
      renderDetailView();
      return;
    }

    // 4. Detail status filter pills
    const statusBtn = target.closest('[data-status-filter]');
    if (statusBtn) {
      state.statusFilter = statusBtn.getAttribute('data-status-filter') || 'all';
      renderDetailView();
      return;
    }

    // 5. Detail rarity chips
    const rarityBtn = target.closest('[data-rarity-filter]');
    if (rarityBtn) {
      state.rarityFilter = rarityBtn.getAttribute('data-rarity-filter') || 'all';
      renderDetailView();
      return;
    }

    // 6. Missing modal format switch
    const missingFormatBtn = target.closest('[data-missing-format]');
    if (missingFormatBtn) {
      state.missingModal.format = missingFormatBtn.getAttribute('data-missing-format') || 'cardmarket';
      renderDetailView();
      return;
    }

    // 7. Named actions
    const actionEl = target.closest('[data-action]');
    if (!actionEl) return;
    const action = actionEl.getAttribute('data-action');

    switch (action) {
      case 'refresh-sets':
        await loadSets(true);
        showToast('Elenco espansioni aggiornato', 'success', 1800);
        break;

      case 'clear-catalog-search':
        state.catalogQuery = '';
        state.catalogLimit = CATALOG_PAGE_SIZE;
        renderCatalogView();
        containerEl.querySelector('#exp-catalog-search')?.focus();
        break;

      case 'reset-catalog-filters':
        state.catalogQuery = '';
        state.catalogFilter = 'all';
        state.catalogLimit = CATALOG_PAGE_SIZE;
        renderCatalogView();
        break;

      case 'load-more-sets':
        state.catalogLimit += CATALOG_PAGE_SIZE;
        renderCatalogView();
        break;

      case 'back-to-catalog':
        state.mode = 'catalog';
        state.missingModal.open = false;
        renderCatalogView();
        requestAnimationFrame(() => {
          window.scrollTo({ top: state.catalogScrollY || 0, behavior: 'instant' });
        });
        break;

      case 'retry-load-set':
        await loadCurrentSetCards();
        break;

      case 'clear-detail-search':
        state.detailQuery = '';
        renderDetailView();
        containerEl.querySelector('#exp-detail-search')?.focus();
        break;

      case 'reset-detail-filters':
        state.statusFilter = 'all';
        state.rarityFilter = 'all';
        state.detailQuery = '';
        renderDetailView();
        break;

      case 'toggle-grid-cols':
        state.gridColsMobile = state.gridColsMobile === 2 ? 3 : 2;
        writeStoredString(STORAGE_KEYS.GRID_COLS, String(state.gridColsMobile));
        renderDetailView();
        break;

      case 'toggle-rapid-mode':
        state.rapidBinderMode = !state.rapidBinderMode;
        writeStoredString(STORAGE_KEYS.RAPID_MODE, state.rapidBinderMode ? '1' : '0');
        renderDetailView();
        showToast(
          state.rapidBinderMode
            ? '⚡ Modalità Raccoglitore 1-Tap ATTIVA'
            : 'Modalità Raccoglitore disattivata',
          'info',
          1800
        );
        break;

      case 'select-print': {
        e.stopPropagation();
        const cardId = actionEl.getAttribute('data-card-id');
        const idx = Number(actionEl.getAttribute('data-print-index'));
        if (cardId && Number.isFinite(idx)) {
          state.selectedPrintIndex.set(String(cardId), idx);
          const card = state.setCards.find((c) => String(c.id) === String(cardId));
          const tile = actionEl.closest('.exp-tile');
          if (card && tile && state.currentSet) {
            patchSingleTile(tile, card, state.currentSet.set_name);
          }
        }
        break;
      }

      case 'qty-inc': {
        e.stopPropagation();
        const cardId = actionEl.getAttribute('data-card-id');
        await handleAdjustPrint(cardId, 1, actionEl.closest('.exp-tile'));
        break;
      }

      case 'qty-dec': {
        e.stopPropagation();
        const cardId = actionEl.getAttribute('data-card-id');
        await handleAdjustPrint(cardId, -1, actionEl.closest('.exp-tile'));
        break;
      }

      case 'open-card-detail': {
        e.stopPropagation();
        const cardId = actionEl.getAttribute('data-card-id');
        handleOpenCardDetail(cardId);
        break;
      }

      case 'card-primary-tap': {
        // Ignore if user clicked the info button inside media
        if (target.closest('[data-action="open-card-detail"]')) return;
        const cardId = actionEl.getAttribute('data-card-id');
        if (state.rapidBinderMode) {
          await handleRapidTap(cardId, actionEl.closest('.exp-tile'));
        } else {
          handleOpenCardDetail(cardId);
        }
        break;
      }

      case 'open-missing-modal':
        state.missingModal.open = true;
        state.missingModal.respectRarityFilter = state.rarityFilter !== 'all';
        renderDetailView();
        break;

      case 'close-missing-modal':
        state.missingModal.open = false;
        renderDetailView();
        break;

      case 'close-missing-modal-backdrop':
        if (target === actionEl) {
          state.missingModal.open = false;
          renderDetailView();
        }
        break;

      case 'toggle-missing-rarity-scope':
        state.missingModal.respectRarityFilter = !state.missingModal.respectRarityFilter;
        renderDetailView();
        break;

      case 'copy-missing-list': {
        const { count, text } = buildMissingExportText(
          state.missingModal.format,
          state.missingModal.respectRarityFilter
        );
        if (count === 0) break;
        try {
          await copyTextToClipboard(text);
          showToast(`Copiate ${count} carte mancanti negli appunti!`, 'success');
        } catch {
          showToast('Seleziona e copia manualmente il testo.', 'error');
        }
        break;
      }

      case 'download-missing-txt': {
        const { count, text } = buildMissingExportText(
          state.missingModal.format,
          state.missingModal.respectRarityFilter
        );
        if (count === 0) break;
        const slug = String(state.currentSet?.set_code || state.currentSet?.set_name || 'set')
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-');
        downloadTextFile(`mancanti-${slug}.txt`, text);
        showToast('File lista mancanti scaricato!', 'success');
        break;
      }

      default:
        break;
    }
  });
}

/* ---------------- Public Init ---------------- */

export function initExpansionsView(containerEl) {
  if (!containerEl) return;
  injectScopedStyles();

  // Cleanup previous listeners if re-mounted
  for (const unsub of unsubscribers) unsub();
  unsubscribers = [];

  state.rootEl = containerEl;

  if (!state.initialized) {
    state.initialized = true;
    bindEvents(containerEl);
  }

  unsubscribers.push(
    vaultBus.on(VAULT_EVENTS.OPEN_EXPANSION, (detail) => {
      if (detail?.setName) {
        openExpansionByName(detail.setName);
      }
    })
  );

  unsubscribers.push(
    vaultBus.on(VAULT_EVENTS.COLLECTION_UPDATED, () => {
      if (state.mode === 'catalog') {
        patchCatalogInPlace();
      } else if (state.mode === 'detail') {
        patchDetailInPlace();
      }
    })
  );

  if (state.mode === 'detail' && state.currentSet) {
    renderDetailView();
  } else {
    renderCatalogView();
  }

  if (state.allSets.length === 0 && !state.setsLoading) {
    loadSets(false);
  }
}
