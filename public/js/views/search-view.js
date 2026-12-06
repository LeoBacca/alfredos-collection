/**
 * Alfredo's Collection — Ultra-Detailed Search View (iPhone PWA + Desktop)
 * Omnibox (IT/EN name, effect text, Set Code IT/EU/EN, 8-digit Passcode)
 * + 11 combinable filters, Quick Presets, Recent Searches, 60fps paginated grid.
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
  ATTRIBUTES_IT,
  RACES_MONSTER_IT,
  SPELL_TRAP_RACES_IT,
  CARD_CATEGORIES,
  getCardPriceEur,
  formatEur,
  getCardImageUrl,
  getDirectCardImageUrl,
  escapeHtml,
} from '../contracts.js';

const PAGE_SIZE = 48;
const DEBOUNCE_MS = 280;
const RECENT_STORAGE_KEY = 'alfredo_ygo_recent_searches_v1';
const MAX_RECENT = 5;

const RARITY_OPTIONS = [
  { value: '', label: 'Tutte le rarità' },
  { value: 'Common', label: 'Common' },
  { value: 'Rare', label: 'Rare' },
  { value: 'Super Rare', label: 'Super Rare' },
  { value: 'Ultra Rare', label: 'Ultra Rare' },
  { value: 'Secret Rare', label: 'Secret Rare' },
  { value: 'Ultimate Rare', label: 'Ultimate Rare' },
  { value: "Collector's Rare", label: "Collector's Rare" },
  { value: 'Platinum Secret Rare', label: 'Platinum Secret Rare' },
  { value: 'Quarter Century Secret Rare', label: 'Quarter Century Secret Rare' },
  { value: 'Ghost Rare', label: 'Ghost Rare' },
  { value: 'Starlight Rare', label: 'Starlight Rare' },
];

const BANLIST_OPTIONS = [
  { value: '', label: 'Tutte (Qualsiasi stato)' },
  { value: 'Banned', label: 'Proibita (Banned)' },
  { value: 'Limited', label: 'Limitata a 1 (Limited)' },
  { value: 'Semi-Limited', label: 'Semi-Limitata a 2' },
];

const SORT_OPTIONS = [
  { value: 'relevance', label: 'Rilevanza / Nome' },
  { value: 'price_desc', label: 'Prezzo € (Decrescente)' },
  { value: 'price_asc', label: 'Prezzo € (Crescente)' },
  { value: 'atk_desc', label: 'ATK (Decrescente)' },
  { value: 'def_desc', label: 'DEF (Decrescente)' },
  { value: 'level_desc', label: 'Livello / Rango (Decrescente)' },
  { value: 'owned_desc', label: 'Quantità Posseduta' },
];

const OWNED_OPTIONS = [
  { value: 'all', label: 'Tutte' },
  { value: 'owned', label: "Ce l'ho" },
  { value: 'missing', label: 'Mancanti' },
  { value: 'duplicates', label: 'Doppie (2x+)' },
];

const QUICK_PRESETS = [
  {
    id: 'iconic-dragons',
    icon: '🐉',
    label: 'Draghi Iconici',
    params: { race: 'Dragon', atkMin: '2500', sort: 'price_desc' },
  },
  {
    id: 'handtraps',
    icon: '⚡',
    label: 'Handtrap & Staple',
    params: { category: 'Effect Monster', levelMin: '1', levelMax: '3', sort: 'price_desc' },
  },
  {
    id: 'qcsr',
    icon: '✨',
    label: 'Quarter Century Secret',
    params: { rarity: 'Quarter Century Secret Rare', sort: 'price_desc' },
  },
  {
    id: 'link-monsters',
    icon: '🔗',
    label: 'Mostri Link',
    params: { category: 'Link', sort: 'price_desc' },
  },
  {
    id: 'high-value',
    icon: '💎',
    label: 'Carte > 15€',
    params: { priceMin: '15', sort: 'price_desc' },
  },
  {
    id: 'my-owned',
    icon: '✅',
    label: 'Nella mia Collezione',
    params: { ownedFilter: 'owned', sort: 'price_desc' },
  },
  {
    id: 'banned',
    icon: '🚫',
    label: 'Proibite (Banlist)',
    params: { banlist: 'Banned', sort: 'price_desc' },
  },
];

const SPELL_SUBTYPES = ['Normal', 'Quick-Play', 'Continuous', 'Equip', 'Field', 'Ritual'];
const TRAP_SUBTYPES = ['Normal', 'Continuous', 'Counter'];

const RACE_LABEL_MAP = new Map([
  ...RACES_MONSTER_IT.map((r) => [r.value.toLowerCase(), r.label]),
  ...SPELL_TRAP_RACES_IT.map((r) => [r.value.toLowerCase(), r.label]),
]);

const CATEGORY_LABEL_MAP = new Map(CARD_CATEGORIES.map((c) => [c.value, c.label]));
const BANLIST_LABEL_MAP = new Map(BANLIST_OPTIONS.map((b) => [b.value, b.label]));
const OWNED_LABEL_MAP = new Map(OWNED_OPTIONS.map((o) => [o.value, o.label]));

function createDefaultFilters() {
  return {
    q: '',
    ownedFilter: 'all',
    category: '',
    attribute: '',
    race: '',
    levelMin: '',
    levelMax: '',
    scale: '',
    atkMin: '',
    atkMax: '',
    defMin: '',
    defMax: '',
    archetype: '',
    setName: '',
    rarity: '',
    priceMin: '',
    priceMax: '',
    banlist: '',
    sort: 'relevance',
  };
}

let rootEl = null;
let state = {
  filters: createDefaultFilters(),
  filtersOpen: false,
  results: [],
  lastBatchLength: 0,
  total: 0,
  offset: 0,
  hasMore: false,
  isLoading: false,
  isLoadingMore: false,
  hasSearched: false,
  error: null,
  detectedCodeInfo: null,
  lookupMode: false,
  lookupAllMatches: [],
  archetypesLoaded: false,
  setsLoaded: false,
};

let cardMap = new Map();
let debounceTimer = null;
let requestSeq = 0;
let sentinelObserver = null;
let lastExternalKey = '';
let lastExternalTs = 0;
let busUnsubs = [];

function injectStylesOnce() {
  if (document.getElementById('vault-search-view-styles')) return;
  const style = document.createElement('style');
  style.id = 'vault-search-view-styles';
  style.textContent = `
    .sv-root {
      display: flex;
      flex-direction: column;
      gap: 14px;
      padding-bottom: calc(24px + var(--safe-bottom, env(safe-area-inset-bottom, 0px)));
    }
    .sv-sticky-top {
      position: sticky;
      top: 0;
      z-index: 20;
      background: linear-gradient(180deg, var(--bg-base, #0b0d14) 82%, rgba(11, 13, 20, 0));
      padding-top: 2px;
      padding-bottom: 8px;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .sv-search-row {
      display: flex;
      gap: 8px;
      align-items: center;
    }
    .sv-omnibox-wrap {
      position: relative;
      flex: 1;
      min-width: 0;
      display: flex;
      align-items: center;
    }
    .sv-omnibox-icon {
      position: absolute;
      left: 13px;
      color: var(--text-muted, #8b93a7);
      pointer-events: none;
      font-size: 16px;
      line-height: 1;
    }
    .sv-omnibox-input {
      width: 100%;
      padding: 12px 40px 12px 38px !important;
      font-size: 15px !important;
      border-radius: var(--radius-lg, 14px) !important;
      background: var(--bg-surface, #141824) !important;
      border: 1px solid var(--border-subtle, rgba(255,255,255,0.1)) !important;
      color: var(--text-primary, #f3f5fa) !important;
      transition: border-color 0.18s ease, box-shadow 0.18s ease;
    }
    .sv-omnibox-input:focus {
      outline: none;
      border-color: var(--gold, #d4af37) !important;
      box-shadow: 0 0 0 3px rgba(212, 175, 55, 0.16);
    }
    .sv-clear-btn {
      position: absolute;
      right: 8px;
      width: 28px;
      height: 28px;
      border-radius: 50%;
      border: none;
      background: rgba(255, 255, 255, 0.08);
      color: var(--text-secondary, #c4cbe0);
      font-size: 16px;
      line-height: 1;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
    }
    .sv-clear-btn:hover {
      background: rgba(255, 255, 255, 0.16);
      color: #fff;
    }
    .sv-clear-btn.is-hidden {
      display: none;
    }
    .sv-filter-toggle {
      flex-shrink: 0;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 11px 14px;
      border-radius: var(--radius-lg, 14px);
      font-weight: 600;
      font-size: 14px;
      white-space: nowrap;
      border: 1px solid var(--border-subtle, rgba(255,255,255,0.12));
      background: var(--bg-surface, #141824);
      color: var(--text-primary, #f3f5fa);
      cursor: pointer;
      transition: all 0.18s ease;
    }
    .sv-filter-toggle.has-active,
    .sv-filter-toggle.is-open {
      border-color: var(--border-gold, rgba(212,175,55,0.55));
      background: rgba(212, 175, 55, 0.12);
      color: var(--gold-bright, #f4d26b);
    }
    .sv-filter-count-badge {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-width: 20px;
      height: 20px;
      padding: 0 6px;
      border-radius: 999px;
      background: var(--gold, #d4af37);
      color: #0b0d14;
      font-size: 11px;
      font-weight: 800;
    }
    @media (max-width: 480px) {
      .sv-filter-btn-label {
        font-size: 13px;
      }
      .sv-filter-toggle {
        padding: 11px 11px;
      }
    }
    .sv-code-hint {
      display: flex;
      align-items: center;
      gap: 8px;
      font-size: 12px;
      color: var(--gold-bright, #f4d26b);
      background: rgba(212, 175, 55, 0.1);
      border: 1px solid rgba(212, 175, 55, 0.28);
      border-radius: var(--radius-sm, 8px);
      padding: 6px 10px;
    }
    .sv-active-chips-bar {
      display: flex;
      align-items: center;
      gap: 6px;
      overflow-x: auto;
      padding-bottom: 2px;
      scrollbar-width: none;
      -webkit-overflow-scrolling: touch;
    }
    .sv-active-chips-bar::-webkit-scrollbar {
      display: none;
    }
    .sv-active-chip {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 5px 10px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 600;
      white-space: nowrap;
      background: rgba(212, 175, 55, 0.14);
      border: 1px solid rgba(212, 175, 55, 0.35);
      color: var(--gold-bright, #f4d26b);
      cursor: pointer;
    }
    .sv-active-chip .sv-chip-x {
      font-weight: 700;
      opacity: 0.85;
    }
    .sv-reset-chip {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 5px 10px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 600;
      white-space: nowrap;
      background: rgba(231, 76, 60, 0.14);
      border: 1px solid rgba(231, 76, 60, 0.35);
      color: #ff8a80;
      cursor: pointer;
    }
    .sv-filters-panel {
      display: none;
      flex-direction: column;
      gap: 14px;
      padding: 16px;
      border-radius: var(--radius-lg, 16px);
      background: var(--bg-surface, #141824);
      border: 1px solid var(--border-subtle, rgba(255,255,255,0.1));
      box-shadow: 0 12px 32px rgba(0, 0, 0, 0.35);
    }
    .sv-filters-panel.is-open {
      display: flex;
    }
    .sv-panel-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding-bottom: 10px;
      border-bottom: 1px solid var(--border-subtle, rgba(255,255,255,0.08));
    }
    .sv-panel-title {
      margin: 0;
      font-size: 15px;
      font-weight: 700;
      color: var(--gold-bright, #f4d26b);
      display: flex;
      align-items: center;
      gap: 6px;
    }
    .sv-filters-grid {
      display: grid;
      grid-template-columns: 1fr;
      gap: 12px;
    }
    @media (min-width: 720px) {
      .sv-filters-grid {
        grid-template-columns: repeat(2, minmax(0, 1fr));
      }
    }
    @media (min-width: 1080px) {
      .sv-filters-grid {
        grid-template-columns: repeat(3, minmax(0, 1fr));
      }
    }
    .sv-field {
      display: flex;
      flex-direction: column;
      gap: 5px;
      min-width: 0;
    }
    .sv-field.sv-span-full {
      grid-column: 1 / -1;
    }
    .sv-field.is-dimmed {
      opacity: 0.45;
    }
    .sv-label {
      font-size: 11px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: var(--text-muted, #8b93a7);
    }
    .sv-range-row {
      display: grid;
      grid-template-columns: 1fr auto 1fr;
      align-items: center;
      gap: 6px;
    }
    .sv-range-sep {
      font-size: 12px;
      color: var(--text-muted, #8b93a7);
      text-align: center;
    }
    .sv-level-scale-row {
      display: grid;
      grid-template-columns: 1fr auto 1fr 0.9fr;
      align-items: center;
      gap: 6px;
    }
    .sv-attr-grid {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
    }
    .sv-attr-chip {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 6px 10px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 700;
      background: var(--bg-elevated, #1c2233);
      border: 1px solid var(--border-subtle, rgba(255,255,255,0.1));
      color: var(--text-secondary, #c4cbe0);
      cursor: pointer;
      transition: transform 0.12s ease, border-color 0.15s ease, background 0.15s ease;
    }
    .sv-attr-chip:active {
      transform: scale(0.96);
    }
    .sv-attr-dot {
      width: 9px;
      height: 9px;
      border-radius: 50%;
      flex-shrink: 0;
    }
    .sv-attr-chip.active {
      color: #fff;
      background: rgba(255, 255, 255, 0.12);
      border-color: var(--attr-color, var(--gold, #d4af37));
      box-shadow: 0 0 0 1px var(--attr-color, var(--gold, #d4af37));
    }
    .sv-panel-footer {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding-top: 8px;
      border-top: 1px solid var(--border-subtle, rgba(255,255,255,0.08));
    }
    .sv-presets-section {
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .sv-section-kicker {
      font-size: 11px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      color: var(--text-muted, #8b93a7);
      display: flex;
      align-items: center;
      justify-content: space-between;
    }
    .sv-chips-scroll {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
    }
    @media (max-width: 640px) {
      .sv-chips-scroll.sv-horizontal-mobile {
        flex-wrap: nowrap;
        overflow-x: auto;
        padding-bottom: 4px;
        scrollbar-width: none;
        -webkit-overflow-scrolling: touch;
      }
      .sv-chips-scroll.sv-horizontal-mobile::-webkit-scrollbar {
        display: none;
      }
    }
    .sv-preset-chip {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 8px 12px;
      border-radius: 999px;
      font-size: 13px;
      font-weight: 600;
      white-space: nowrap;
      background: var(--bg-surface, #141824);
      border: 1px solid var(--border-subtle, rgba(255,255,255,0.1));
      color: var(--text-primary, #f3f5fa);
      cursor: pointer;
      transition: border-color 0.15s ease, background 0.15s ease, transform 0.12s ease;
    }
    .sv-preset-chip:hover {
      border-color: var(--border-gold, rgba(212,175,55,0.45));
      background: rgba(212, 175, 55, 0.08);
    }
    .sv-preset-chip:active {
      transform: scale(0.97);
    }
    .sv-recent-chip {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 6px 11px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 500;
      white-space: nowrap;
      background: var(--bg-elevated, #1c2233);
      border: 1px solid var(--border-subtle, rgba(255,255,255,0.08));
      color: var(--text-secondary, #c4cbe0);
      cursor: pointer;
    }
    .sv-recent-chip:hover {
      border-color: var(--gold, #d4af37);
      color: var(--text-primary, #fff);
    }
    .sv-results-bar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 4px 2px;
    }
    .sv-results-count {
      font-size: 13px;
      color: var(--text-secondary, #c4cbe0);
      font-weight: 600;
    }
    .sv-results-count strong {
      color: var(--gold-bright, #f4d26b);
    }
    .sv-sort-wrap {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-size: 12px;
      color: var(--text-muted, #8b93a7);
    }
    .sv-sort-wrap select {
      padding: 6px 10px !important;
      font-size: 12px !important;
      min-height: 34px;
    }
    .sv-tile-media {
      position: relative;
      aspect-ratio: 59 / 86;
      border-radius: var(--radius-sm, 8px);
      overflow: hidden;
      background: #0f1320;
    }
    .sv-tile-media img {
      width: 100%;
      height: 100%;
      object-fit: cover;
      display: block;
    }
    .sv-tile-owned-pill {
      position: absolute;
      top: 6px;
      right: 6px;
      padding: 3px 7px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 800;
      background: rgba(16, 185, 129, 0.92);
      color: #041c13;
      box-shadow: 0 2px 8px rgba(0, 0, 0, 0.45);
      backdrop-filter: blur(4px);
    }
    .sv-tile-owned-pill.is-empty {
      display: none;
    }
    .sv-tile-match-badge {
      position: absolute;
      left: 6px;
      bottom: 6px;
      max-width: calc(100% - 12px);
      padding: 2px 6px;
      border-radius: 6px;
      font-size: 10px;
      font-weight: 700;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      background: rgba(11, 13, 20, 0.86);
      border: 1px solid rgba(212, 175, 55, 0.5);
      color: var(--gold-bright, #f4d26b);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .sv-tile-body {
      display: flex;
      flex-direction: column;
      gap: 4px;
      padding-top: 8px;
      flex: 1;
    }
    .sv-tile-name {
      font-size: 13px;
      font-weight: 700;
      line-height: 1.25;
      color: var(--text-primary, #f3f5fa);
      display: -webkit-box;
      -webkit-line-clamp: 2;
      -webkit-box-orient: vertical;
      overflow: hidden;
    }
    .sv-tile-en {
      font-size: 11px;
      color: var(--text-muted, #8b93a7);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .sv-tile-stats {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 5px;
      font-size: 11px;
      color: var(--text-secondary, #c4cbe0);
      margin-top: 2px;
    }
    .sv-tile-folders {
      display: flex;
      flex-wrap: wrap;
      gap: 4px;
      margin-top: 3px;
    }
    .sv-tile-folders[hidden] {
      display: none;
    }
    .sv-folder-chip {
      font-size: 10px !important;
      padding: 2px 6px !important;
      line-height: 1.25;
      max-width: 100%;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .sv-stat-dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      display: inline-block;
      flex-shrink: 0;
    }
    .sv-tile-footer {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      margin-top: auto;
      padding-top: 6px;
      border-top: 1px solid rgba(255, 255, 255, 0.06);
    }
    .sv-tile-price {
      font-size: 12px;
      font-weight: 700;
      color: var(--gold-bright, #f4d26b);
      white-space: nowrap;
    }
    .sv-load-more-wrap {
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 10px;
      padding: 14px 0 8px;
    }
    .sv-sentinel {
      width: 100%;
      height: 8px;
    }
    .sv-skeleton-card {
      aspect-ratio: 59 / 108;
      border-radius: var(--radius-md, 12px);
    }
  `;
  document.head.appendChild(style);
}

function loadRecentSearches() {
  try {
    const raw = localStorage.getItem(RECENT_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.slice(0, MAX_RECENT) : [];
  } catch {
    return [];
  }
}

function saveRecentSearch(filters) {
  const label = buildSearchSummaryLabel(filters);
  if (!label) return;
  const compact = {};
  for (const [k, v] of Object.entries(filters)) {
    if (k === 'ownedFilter' && v === 'all') continue;
    if (k === 'sort' && v === 'relevance') continue;
    if (v !== '' && v != null) compact[k] = v;
  }
  if (Object.keys(compact).length === 0) return;

  const existing = loadRecentSearches();
  const deduped = existing.filter((item) => item.label !== label);
  const next = [{ label, params: compact, ts: Date.now() }, ...deduped].slice(0, MAX_RECENT);
  try {
    localStorage.setItem(RECENT_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage quota errors in private mode
  }
}

function clearRecentSearches() {
  try {
    localStorage.removeItem(RECENT_STORAGE_KEY);
  } catch {
    // ignore
  }
  renderPresetsAndRecent();
}

function buildSearchSummaryLabel(f) {
  const parts = [];
  if (f.q?.trim()) parts.push(`"${f.q.trim()}"`);
  if (f.archetype?.trim()) parts.push(f.archetype.trim());
  if (f.setName?.trim()) parts.push(f.setName.trim().slice(0, 22));
  if (f.rarity) parts.push(getRarityInfo(f.rarity).short);
  if (f.attribute && ATTRIBUTES_IT[f.attribute]) parts.push(ATTRIBUTES_IT[f.attribute].label);
  if (f.race) parts.push(RACE_LABEL_MAP.get(f.race.toLowerCase()) || f.race);
  if (f.category) parts.push(CATEGORY_LABEL_MAP.get(f.category) || f.category);
  if (f.banlist) parts.push(f.banlist);
  if (f.ownedFilter && f.ownedFilter !== 'all') parts.push(OWNED_LABEL_MAP.get(f.ownedFilter) || f.ownedFilter);
  if (f.priceMin || f.priceMax) parts.push(`€${f.priceMin || '0'}-${f.priceMax || '∞'}`);
  if (f.atkMin || f.atkMax) parts.push(`ATK ${f.atkMin || '0'}-${f.atkMax || '∞'}`);
  if (f.defMin || f.defMax) parts.push(`DEF ${f.defMin || '0'}-${f.defMax || '∞'}`);
  if (f.levelMin || f.levelMax) parts.push(`LV ${f.levelMin || '0'}-${f.levelMax || '13'}`);
  if (f.scale !== '') parts.push(`Scala ${f.scale}`);
  return parts.slice(0, 3).join(' • ');
}

function countActiveFilters(f = state.filters) {
  let count = 0;
  if (f.ownedFilter && f.ownedFilter !== 'all') count++;
  if (f.category) count++;
  if (f.attribute) count++;
  if (f.race) count++;
  if (f.levelMin !== '' || f.levelMax !== '') count++;
  if (f.scale !== '') count++;
  if (f.atkMin !== '' || f.atkMax !== '') count++;
  if (f.defMin !== '' || f.defMax !== '') count++;
  if (f.archetype?.trim()) count++;
  if (f.setName?.trim()) count++;
  if (f.rarity) count++;
  if (f.priceMin !== '' || f.priceMax !== '') count++;
  if (f.banlist) count++;
  return count;
}

function hasAnyQueryOrFilter(f = state.filters) {
  return Boolean(f.q?.trim()) || countActiveFilters(f) > 0;
}

function detectCodeOrPasscode(rawQ) {
  const q = String(rawQ || '').trim();
  if (!q) return null;
  if (/^\d{6,9}$/.test(q)) {
    return { type: 'passcode', raw: q, label: `Passcode #${q.padStart(8, '0')}` };
  }
  const norm = normalizeSetCode(q);
  if (norm && !norm.isPrefixOnly) {
    const mappedNote = norm.mappedPrefix !== norm.prefix ? ` → ${norm.canonical}` : '';
    return {
      type: 'setcode',
      raw: q,
      norm,
      label: `Codice Set: ${norm.raw}${mappedNote}`,
    };
  }
  return null;
}

function getCardDisplayName(card) {
  return card?.name_it || card?.name || 'Carta sconosciuta';
}

function getCardEnglishSubtitle(card) {
  const main = getCardDisplayName(card);
  const en = card?.name_en || card?.en_name || (card?.name_it && card?.name !== card?.name_it ? card.name : '');
  if (!en || en.toLowerCase() === main.toLowerCase()) return '';
  return en;
}

function formatCardQuickStats(card) {
  const typeStr = String(card?.type || '');
  const isSpell = typeStr.includes('Spell');
  const isTrap = typeStr.includes('Trap');

  if (isSpell || isTrap) {
    const kind = isSpell ? 'Magia' : 'Trappola';
    const sub = RACE_LABEL_MAP.get(String(card?.race || '').toLowerCase()) || card?.race || '';
    const dotColor = isSpell ? '#1abc9c' : '#c03986';
    return `<span class="sv-stat-dot" style="background:${dotColor}"></span><span>${escapeHtml(kind)}${sub ? ` • ${escapeHtml(sub)}` : ''}</span>`;
  }

  const parts = [];
  const attrMeta = card?.attribute ? ATTRIBUTES_IT[String(card.attribute).toUpperCase()] : null;
  if (attrMeta) {
    parts.push(`<span class="sv-stat-dot" style="background:${attrMeta.color}" title="${escapeHtml(attrMeta.label)}"></span>`);
  }
  if (card?.linkval != null) {
    parts.push(`<span>LINK-${escapeHtml(card.linkval)}</span>`);
  } else if (card?.level != null) {
    const icon = typeStr.includes('XYZ') ? '☆' : '★';
    parts.push(`<span>${icon}${escapeHtml(card.level)}</span>`);
  }
  if (card?.scale != null) {
    parts.push(`<span>◆${escapeHtml(card.scale)}</span>`);
  }
  const atk = card?.atk != null ? (Number(card.atk) < 0 ? '?' : card.atk) : null;
  const def = card?.def != null ? (Number(card.def) < 0 ? '?' : card.def) : null;
  if (atk !== null) {
    if (card?.linkval != null || def === null) {
      parts.push(`<span>ATK ${escapeHtml(atk)}</span>`);
    } else {
      parts.push(`<span>${escapeHtml(atk)}/${escapeHtml(def)}</span>`);
    }
  }
  return parts.join('');
}

function findMatchingSetEntry(card) {
  const sets = Array.isArray(card?.card_sets) ? card.card_sets : [];
  if (!sets.length) return card?.setEntry || null;

  // 1. If searching by exact set code
  if (state.detectedCodeInfo?.type === 'setcode') {
    const exactCode = sets.find((s) => matchSetCodes(s.set_code, state.detectedCodeInfo.raw));
    if (exactCode) return exactCode;
  }

  // 2. If setName + rarity filters active
  const setNeedle = state.filters.setName?.trim().toLowerCase();
  const rarityNeedle = state.filters.rarity?.trim().toLowerCase();
  if (setNeedle && rarityNeedle) {
    const both = sets.find(
      (s) =>
        String(s.set_name || '').toLowerCase().includes(setNeedle) &&
        String(s.set_rarity || '').toLowerCase().includes(rarityNeedle)
    );
    if (both) return both;
  }
  if (setNeedle) {
    const bySet = sets.find((s) => String(s.set_name || '').toLowerCase().includes(setNeedle));
    if (bySet) return bySet;
  }
  if (rarityNeedle) {
    const byRarity = sets.find((s) => String(s.set_rarity || '').toLowerCase().includes(rarityNeedle));
    if (byRarity) return byRarity;
  }

  // 3. Prefer a printing from Alfredo's active Set Folders (missing folder first)
  const folderStatus = store.getCardFolderStatus?.(card);
  if (folderStatus?.inFolders?.length > 0) {
    const missingFolder = folderStatus.inFolders.find((f) => f.isMissing);
    if (missingFolder?.primaryPrint) return missingFolder.primaryPrint;
    if (folderStatus.inFolders[0]?.primaryPrint) return folderStatus.inFolders[0].primaryPrint;
  }

  return card?.setEntry || sets[0] || null;
}

function renderTileFolderPillsHtml(card) {
  const status = store.getCardFolderStatus?.(card);
  if (!status || !Array.isArray(status.inFolders) || status.inFolders.length === 0) return '';

  const shown = status.inFolders.slice(0, 2);
  const extra = status.inFolders.length - shown.length;
  const chips = shown
    .map((f) => {
      const codeLabel = f.setCode || (f.cardSetCode ? f.cardSetCode.split('-')[0] : '') || f.setName.slice(0, 10);
      if (!f.isMissing) {
        return `<span class="folder-pill-owned sv-folder-chip" title="${escapeHtml(f.setName)} — Già presente (${f.ownedQty}x)">🟢 ${escapeHtml(codeLabel)} (${f.ownedQty}x)</span>`;
      }
      return `<span class="folder-pill-missing sv-folder-chip" title="${escapeHtml(f.setName)} — Ti manca in questa cartella">🟡 Manca: ${escapeHtml(codeLabel)}</span>`;
    })
    .join('');
  const extraHtml = extra > 0
    ? `<span class="folder-pill-neutral sv-folder-chip" title="Presente in altre ${extra} cartelle">+${extra}</span>`
    : '';
  return `${chips}${extraHtml}`;
}

function applyClientFiltersToLookup(cards, f) {
  return cards.filter((card) => {
    const qty = store.getCardTotalQty(card.id);
    if (f.ownedFilter === 'owned' && qty <= 0) return false;
    if (f.ownedFilter === 'missing' && qty > 0) return false;
    if (f.ownedFilter === 'duplicates' && qty < 2) return false;

    const typeStr = String(card.type || '');
    if (f.category) {
      if (f.category === 'monster') {
        if (!typeStr.includes('Monster')) return false;
      } else if (!typeStr.toLowerCase().includes(f.category.toLowerCase())) {
        return false;
      }
    }
    if (f.attribute && String(card.attribute || '').toUpperCase() !== f.attribute.toUpperCase()) return false;
    if (f.race && String(card.race || '').toLowerCase() !== f.race.toLowerCase()) return false;

    const lv = card.linkval ?? card.level;
    if (f.levelMin !== '' && (lv == null || Number(lv) < Number(f.levelMin))) return false;
    if (f.levelMax !== '' && (lv == null || Number(lv) > Number(f.levelMax))) return false;
    if (f.scale !== '' && (card.scale == null || Number(card.scale) !== Number(f.scale))) return false;

    if (f.atkMin !== '' && (card.atk == null || Number(card.atk) < Number(f.atkMin))) return false;
    if (f.atkMax !== '' && (card.atk == null || Number(card.atk) > Number(f.atkMax))) return false;
    if (f.defMin !== '' && (card.def == null || Number(card.def) < Number(f.defMin))) return false;
    if (f.defMax !== '' && (card.def == null || Number(card.def) > Number(f.defMax))) return false;

    if (f.archetype?.trim()) {
      const arch = String(card.archetype || '').toLowerCase();
      if (!arch.includes(f.archetype.trim().toLowerCase())) return false;
    }
    const sets = Array.isArray(card.card_sets) ? card.card_sets : [];
    if (f.setName?.trim()) {
      const sn = f.setName.trim().toLowerCase();
      if (!sets.some((s) => String(s.set_name || '').toLowerCase().includes(sn))) return false;
    }
    if (f.rarity) {
      const rn = f.rarity.toLowerCase();
      if (!sets.some((s) => String(s.set_rarity || '').toLowerCase().includes(rn))) return false;
    }
    const price = getCardPriceEur(card);
    if (f.priceMin !== '' && price < Number(f.priceMin)) return false;
    if (f.priceMax !== '' && price > Number(f.priceMax)) return false;

    if (f.banlist) {
      const banTcg = String(card.banlist_info?.ban_tcg || '').toLowerCase();
      if (banTcg !== f.banlist.toLowerCase()) return false;
    }
    return true;
  });
}

function sortCardsLocally(list, sortKey) {
  const arr = [...list];
  switch (sortKey) {
    case 'price_desc':
      return arr.sort((a, b) => getCardPriceEur(b) - getCardPriceEur(a));
    case 'price_asc':
      return arr.sort((a, b) => getCardPriceEur(a) - getCardPriceEur(b));
    case 'atk_desc':
      return arr.sort((a, b) => (Number(b.atk) || -1) - (Number(a.atk) || -1));
    case 'def_desc':
      return arr.sort((a, b) => (Number(b.def) || -1) - (Number(a.def) || -1));
    case 'level_desc':
      return arr.sort((a, b) => (Number(b.linkval ?? b.level) || -1) - (Number(a.linkval ?? a.level) || -1));
    case 'owned_desc':
      return arr.sort((a, b) => store.getCardTotalQty(b.id) - store.getCardTotalQty(a.id));
    default:
      return arr.sort((a, b) => getCardDisplayName(a).localeCompare(getCardDisplayName(b), 'it'));
  }
}

function buildApiFilterPayload(offset = 0) {
  const f = state.filters;
  const payload = {
    ownedFilter: f.ownedFilter || 'all',
    sort: f.sort || 'relevance',
    limit: PAGE_SIZE,
    offset,
  };
  if (f.q?.trim()) payload.q = f.q.trim();
  if (f.category) payload.category = f.category;
  if (f.attribute) payload.attribute = f.attribute;
  if (f.race) payload.race = f.race;
  if (f.levelMin !== '') payload.levelMin = Number(f.levelMin);
  if (f.levelMax !== '') payload.levelMax = Number(f.levelMax);
  if (f.scale !== '') payload.scale = Number(f.scale);
  if (f.atkMin !== '') payload.atkMin = Number(f.atkMin);
  if (f.atkMax !== '') payload.atkMax = Number(f.atkMax);
  if (f.defMin !== '') payload.defMin = Number(f.defMin);
  if (f.defMax !== '') payload.defMax = Number(f.defMax);
  if (f.archetype?.trim()) payload.archetype = f.archetype.trim();
  if (f.setName?.trim()) payload.setName = f.setName.trim();
  if (f.rarity) payload.rarity = f.rarity;
  if (f.priceMin !== '') payload.priceMin = Number(f.priceMin);
  if (f.priceMax !== '') payload.priceMax = Number(f.priceMax);
  if (f.banlist) payload.banlist = f.banlist;
  return payload;
}

async function loadDatalistMetadata() {
  if (!rootEl) return;
  if (!state.archetypesLoaded) {
    state.archetypesLoaded = true;
    try {
      const archetypes = await api.getArchetypes();
      const dl = rootEl.querySelector('#sv-archetypes-list');
      if (dl && Array.isArray(archetypes)) {
        const names = archetypes
          .map((a) => (typeof a === 'string' ? a : a?.archetype_name || a?.name || ''))
          .filter(Boolean);
        dl.innerHTML = names.map((n) => `<option value="${escapeHtml(n)}"></option>`).join('');
      }
    } catch {
      state.archetypesLoaded = false;
    }
  }
  if (!state.setsLoaded) {
    state.setsLoaded = true;
    try {
      const sets = await api.getSets();
      const dl = rootEl.querySelector('#sv-sets-list');
      if (dl && Array.isArray(sets)) {
        const names = sets.map((s) => (typeof s === 'string' ? s : s?.set_name || '')).filter(Boolean);
        dl.innerHTML = names.map((n) => `<option value="${escapeHtml(n)}"></option>`).join('');
      }
    } catch {
      state.setsLoaded = false;
    }
  }
}

function buildRaceOptionsHtml(category, selectedRace) {
  let html = '<option value="">Tutti i tipi</option>';
  if (category === 'Spell Card') {
    const spellList = SPELL_TRAP_RACES_IT.filter((r) => SPELL_SUBTYPES.includes(r.value));
    html += spellList
      .map((r) => `<option value="${escapeHtml(r.value)}"${selectedRace === r.value ? ' selected' : ''}>${escapeHtml(r.label)}</option>`)
      .join('');
    return html;
  }
  if (category === 'Trap Card') {
    const trapList = SPELL_TRAP_RACES_IT.filter((r) => TRAP_SUBTYPES.includes(r.value));
    html += trapList
      .map((r) => `<option value="${escapeHtml(r.value)}"${selectedRace === r.value ? ' selected' : ''}>${escapeHtml(r.label)}</option>`)
      .join('');
    return html;
  }
  if (!category) {
    html += '<optgroup label="Tipi Mostro">';
    html += RACES_MONSTER_IT.map(
      (r) => `<option value="${escapeHtml(r.value)}"${selectedRace === r.value ? ' selected' : ''}>${escapeHtml(r.label)}</option>`
    ).join('');
    html += '</optgroup><optgroup label="Sottotipi Magia / Trappola">';
    html += SPELL_TRAP_RACES_IT.map(
      (r) => `<option value="${escapeHtml(r.value)}"${selectedRace === r.value ? ' selected' : ''}>${escapeHtml(r.label)}</option>`
    ).join('');
    html += '</optgroup>';
    return html;
  }
  html += RACES_MONSTER_IT.map(
    (r) => `<option value="${escapeHtml(r.value)}"${selectedRace === r.value ? ' selected' : ''}>${escapeHtml(r.label)}</option>`
  ).join('');
  return html;
}

function renderShell() {
  if (!rootEl) return;

  state.filtersOpen = false;

  rootEl.innerHTML = `
    <div class="sv-root">
      <div class="sv-sticky-top">
        <div class="sv-search-row">
          <div class="sv-omnibox-wrap search-bar-wrap">
            <span class="sv-omnibox-icon" aria-hidden="true">🔍</span>
            <input
              id="sv-omnibox"
              class="input sv-omnibox-input"
              type="search"
              enterkeyhint="search"
              autocomplete="off"
              autocorrect="off"
              spellcheck="false"
              placeholder="Nome IT/EN, effetto, codice (RA01-IT008) o passcode..."
              aria-label="Cerca carte Yu-Gi-Oh!"
            />
            <button id="sv-clear-q" class="sv-clear-btn is-hidden" type="button" aria-label="Pulisci ricerca" title="Pulisci">×</button>
          </div>
          <button id="sv-toggle-filters" class="sv-filter-toggle" type="button" aria-expanded="false" aria-controls="sv-filters-panel">
            <span>⚙️ <span class="sv-filter-btn-label">Filtri Dettagliati</span></span>
            <span id="sv-filter-badge" class="sv-filter-count-badge" style="display:none">0</span>
          </button>
        </div>

        <div id="sv-code-hint" class="sv-code-hint" style="display:none"></div>
        <div id="sv-active-chips" class="sv-active-chips-bar" style="display:none" aria-label="Filtri attivi"></div>
      </div>

      <section id="sv-filters-panel" class="sv-filters-panel panel" aria-label="Filtri avanzati">
        <div class="sv-panel-header">
          <h3 class="sv-panel-title">🎛️ Filtri Dettagliati</h3>
          <button id="sv-close-filters" class="btn btn-ghost btn-sm" type="button">Chiudi ✕</button>
        </div>

        <div class="sv-filters-grid">
          <div class="sv-field sv-span-full">
            <span class="sv-label">Stato Collezione</span>
            <div id="sv-owned-pills" class="pill-group" role="group" aria-label="Stato collezione">
              ${OWNED_OPTIONS.map(
                (o) =>
                  `<button type="button" class="pill${o.value === 'all' ? ' active' : ''}" data-owned="${escapeHtml(o.value)}">${escapeHtml(o.label)}</button>`
              ).join('')}
            </div>
          </div>

          <div class="sv-field">
            <label class="sv-label" for="sv-category">Categoria / Tipo Carta</label>
            <select id="sv-category" class="select">
              ${CARD_CATEGORIES.map((c) => `<option value="${escapeHtml(c.value)}">${escapeHtml(c.label)}</option>`).join('')}
            </select>
          </div>

          <div class="sv-field">
            <label class="sv-label" for="sv-race" id="sv-race-label">Tipo Mostro / Sottotipo</label>
            <select id="sv-race" class="select">
              ${buildRaceOptionsHtml('', '')}
            </select>
          </div>

          <div class="sv-field">
            <label class="sv-label" for="sv-rarity">Rarità</label>
            <select id="sv-rarity" class="select">
              ${RARITY_OPTIONS.map((r) => `<option value="${escapeHtml(r.value)}">${escapeHtml(r.label)}</option>`).join('')}
            </select>
          </div>

          <div class="sv-field sv-span-full" id="sv-field-attribute">
            <span class="sv-label">Attributo</span>
            <div id="sv-attr-chips" class="sv-attr-grid" role="group" aria-label="Attributo mostro">
              ${Object.entries(ATTRIBUTES_IT)
                .map(
                  ([key, meta]) => `
                    <button
                      type="button"
                      class="sv-attr-chip"
                      data-attr="${escapeHtml(key)}"
                      style="--attr-color:${meta.color}"
                    >
                      <span class="sv-attr-dot" style="background:${meta.color}"></span>
                      <span>${escapeHtml(meta.label)}</span>
                    </button>`
                )
                .join('')}
            </div>
          </div>

          <div class="sv-field" id="sv-field-level">
            <span class="sv-label">Livello / Rango / Link &amp; Scala</span>
            <div class="sv-level-scale-row">
              <input id="sv-level-min" class="input" type="number" inputmode="numeric" min="0" max="13" placeholder="Min" aria-label="Livello minimo" />
              <span class="sv-range-sep">–</span>
              <input id="sv-level-max" class="input" type="number" inputmode="numeric" min="0" max="13" placeholder="Max" aria-label="Livello massimo" />
              <input id="sv-scale" class="input" type="number" inputmode="numeric" min="0" max="13" placeholder="Scala" aria-label="Scala Pendulum" />
            </div>
          </div>

          <div class="sv-field" id="sv-field-atk">
            <span class="sv-label">ATK (Attacco)</span>
            <div class="sv-range-row">
              <input id="sv-atk-min" class="input" type="number" inputmode="numeric" min="0" step="100" placeholder="da (es. 2500)" aria-label="ATK minimo" />
              <span class="sv-range-sep">–</span>
              <input id="sv-atk-max" class="input" type="number" inputmode="numeric" min="0" step="100" placeholder="a" aria-label="ATK massimo" />
            </div>
          </div>

          <div class="sv-field" id="sv-field-def">
            <span class="sv-label">DEF (Difesa)</span>
            <div class="sv-range-row">
              <input id="sv-def-min" class="input" type="number" inputmode="numeric" min="0" step="100" placeholder="da" aria-label="DEF minimo" />
              <span class="sv-range-sep">–</span>
              <input id="sv-def-max" class="input" type="number" inputmode="numeric" min="0" step="100" placeholder="a" aria-label="DEF massimo" />
            </div>
          </div>

          <div class="sv-field">
            <label class="sv-label" for="sv-archetype">Archetipo</label>
            <input id="sv-archetype" class="input" type="text" list="sv-archetypes-list" placeholder="Es. Blue-Eyes, Kashtira, Branded..." autocomplete="off" />
            <datalist id="sv-archetypes-list"></datalist>
          </div>

          <div class="sv-field">
            <label class="sv-label" for="sv-setname">Espansione (Set)</label>
            <input id="sv-setname" class="input" type="text" list="sv-sets-list" placeholder="Es. 25th Anniversary Rarity Collection..." autocomplete="off" />
            <datalist id="sv-sets-list"></datalist>
          </div>

          <div class="sv-field">
            <span class="sv-label">Prezzo Cardmarket (€)</span>
            <div class="sv-range-row">
              <input id="sv-price-min" class="input" type="number" inputmode="decimal" min="0" step="0.5" placeholder="da €" aria-label="Prezzo minimo" />
              <span class="sv-range-sep">–</span>
              <input id="sv-price-max" class="input" type="number" inputmode="decimal" min="0" step="0.5" placeholder="a €" aria-label="Prezzo massimo" />
            </div>
          </div>

          <div class="sv-field">
            <label class="sv-label" for="sv-banlist">Banlist TCG</label>
            <select id="sv-banlist" class="select">
              ${BANLIST_OPTIONS.map((b) => `<option value="${escapeHtml(b.value)}">${escapeHtml(b.label)}</option>`).join('')}
            </select>
          </div>
        </div>

        <div class="sv-panel-footer">
          <button id="sv-reset-all-btn" class="btn btn-ghost btn-sm" type="button">↺ Azzera tutto</button>
          <button id="sv-apply-close-btn" class="btn btn-primary btn-sm" type="button">Mostra risultati</button>
        </div>
      </section>

      <section id="sv-presets-wrap" class="sv-presets-section"></section>

      <div id="sv-results-bar" class="sv-results-bar" style="display:none">
        <div id="sv-results-count" class="sv-results-count"></div>
        <label class="sv-sort-wrap">
          <span>Ordina:</span>
          <select id="sv-sort" class="select">
            ${SORT_OPTIONS.map((s) => `<option value="${escapeHtml(s.value)}">${escapeHtml(s.label)}</option>`).join('')}
          </select>
        </label>
      </div>

      <div id="sv-results-area"></div>
    </div>
  `;
}

function syncControlsFromState() {
  if (!rootEl) return;
  const f = state.filters;

  const setVal = (sel, val) => {
    const el = rootEl.querySelector(sel);
    if (el && el.value !== String(val ?? '')) {
      el.value = String(val ?? '');
    }
  };

  setVal('#sv-omnibox', f.q);
  setVal('#sv-category', f.category);

  // Rebuild race options dynamically if category changed
  const raceSelect = rootEl.querySelector('#sv-race');
  if (raceSelect) {
    raceSelect.innerHTML = buildRaceOptionsHtml(f.category, f.race);
    raceSelect.value = f.race || '';
  }

  const raceLabel = rootEl.querySelector('#sv-race-label');
  if (raceLabel) {
    if (f.category === 'Spell Card') raceLabel.textContent = 'Sottotipo Magia';
    else if (f.category === 'Trap Card') raceLabel.textContent = 'Sottotipo Trappola';
    else if (f.category) raceLabel.textContent = 'Tipo Mostro';
    else raceLabel.textContent = 'Tipo Mostro / Sottotipo';
  }

  const isSpellOrTrap = f.category === 'Spell Card' || f.category === 'Trap Card';
  for (const id of ['#sv-field-attribute', '#sv-field-level', '#sv-field-atk', '#sv-field-def']) {
    const fieldEl = rootEl.querySelector(id);
    if (fieldEl) fieldEl.classList.toggle('is-dimmed', isSpellOrTrap);
  }

  setVal('#sv-rarity', f.rarity);
  setVal('#sv-level-min', f.levelMin);
  setVal('#sv-level-max', f.levelMax);
  setVal('#sv-scale', f.scale);
  setVal('#sv-atk-min', f.atkMin);
  setVal('#sv-atk-max', f.atkMax);
  setVal('#sv-def-min', f.defMin);
  setVal('#sv-def-max', f.defMax);
  setVal('#sv-archetype', f.archetype);
  setVal('#sv-setname', f.setName);
  setVal('#sv-price-min', f.priceMin);
  setVal('#sv-price-max', f.priceMax);
  setVal('#sv-banlist', f.banlist);
  setVal('#sv-sort', f.sort);

  // Owned pills
  rootEl.querySelectorAll('#sv-owned-pills .pill').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.owned === (f.ownedFilter || 'all'));
  });

  // Attribute chips
  rootEl.querySelectorAll('#sv-attr-chips .sv-attr-chip').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.attr === f.attribute);
  });

  // Clear button visibility
  const clearBtn = rootEl.querySelector('#sv-clear-q');
  if (clearBtn) {
    clearBtn.classList.toggle('is-hidden', !f.q);
  }

  // Filter toggle badge & state
  const activeCount = countActiveFilters(f);
  const toggleBtn = rootEl.querySelector('#sv-toggle-filters');
  const badge = rootEl.querySelector('#sv-filter-badge');
  const panel = rootEl.querySelector('#sv-filters-panel');

  if (badge) {
    badge.textContent = String(activeCount);
    badge.style.display = activeCount > 0 ? 'inline-flex' : 'none';
  }
  if (toggleBtn) {
    toggleBtn.classList.toggle('has-active', activeCount > 0);
    toggleBtn.classList.toggle('is-open', state.filtersOpen);
    toggleBtn.setAttribute('aria-expanded', state.filtersOpen ? 'true' : 'false');
  }
  if (panel) {
    panel.classList.toggle('is-open', state.filtersOpen);
  }

  // Code/Passcode detection hint
  const codeHint = rootEl.querySelector('#sv-code-hint');
  state.detectedCodeInfo = detectCodeOrPasscode(f.q);
  if (codeHint) {
    if (state.detectedCodeInfo) {
      codeHint.innerHTML = `<span>🎯</span><span>Ricerca diretta attiva — <strong>${escapeHtml(state.detectedCodeInfo.label)}</strong></span>`;
      codeHint.style.display = 'flex';
    } else {
      codeHint.style.display = 'none';
    }
  }

  renderActiveFilterChips();
  renderPresetsAndRecent();
}

function renderActiveFilterChips() {
  if (!rootEl) return;
  const bar = rootEl.querySelector('#sv-active-chips');
  if (!bar) return;

  const f = state.filters;
  const chips = [];

  if (f.ownedFilter && f.ownedFilter !== 'all') {
    chips.push({ key: 'ownedFilter', label: `Collezione: ${OWNED_LABEL_MAP.get(f.ownedFilter) || f.ownedFilter}` });
  }
  if (f.category) {
    chips.push({ key: 'category', label: CATEGORY_LABEL_MAP.get(f.category) || f.category });
  }
  if (f.attribute && ATTRIBUTES_IT[f.attribute]) {
    chips.push({ key: 'attribute', label: `Attr: ${ATTRIBUTES_IT[f.attribute].label}` });
  }
  if (f.race) {
    chips.push({ key: 'race', label: `Tipo: ${RACE_LABEL_MAP.get(f.race.toLowerCase()) || f.race}` });
  }
  if (f.levelMin !== '' || f.levelMax !== '') {
    const txt =
      f.levelMin !== '' && f.levelMax !== ''
        ? `LV ${f.levelMin}–${f.levelMax}`
        : f.levelMin !== ''
          ? `LV ≥ ${f.levelMin}`
          : `LV ≤ ${f.levelMax}`;
    chips.push({ key: 'level', label: txt });
  }
  if (f.scale !== '') {
    chips.push({ key: 'scale', label: `Scala ${f.scale}` });
  }
  if (f.atkMin !== '' || f.atkMax !== '') {
    const txt =
      f.atkMin !== '' && f.atkMax !== ''
        ? `ATK ${f.atkMin}–${f.atkMax}`
        : f.atkMin !== ''
          ? `ATK ≥ ${f.atkMin}`
          : `ATK ≤ ${f.atkMax}`;
    chips.push({ key: 'atk', label: txt });
  }
  if (f.defMin !== '' || f.defMax !== '') {
    const txt =
      f.defMin !== '' && f.defMax !== ''
        ? `DEF ${f.defMin}–${f.defMax}`
        : f.defMin !== ''
          ? `DEF ≥ ${f.defMin}`
          : `DEF ≤ ${f.defMax}`;
    chips.push({ key: 'def', label: txt });
  }
  if (f.archetype?.trim()) {
    chips.push({ key: 'archetype', label: `Archetipo: ${f.archetype.trim()}` });
  }
  if (f.setName?.trim()) {
    chips.push({ key: 'setName', label: `Set: ${f.setName.trim()}` });
  }
  if (f.rarity) {
    chips.push({ key: 'rarity', label: `Rarità: ${f.rarity}` });
  }
  if (f.priceMin !== '' || f.priceMax !== '') {
    const txt =
      f.priceMin !== '' && f.priceMax !== ''
        ? `€ ${f.priceMin}–${f.priceMax}`
        : f.priceMin !== ''
          ? `≥ ${f.priceMin}€`
          : `≤ ${f.priceMax}€`;
    chips.push({ key: 'price', label: txt });
  }
  if (f.banlist) {
    chips.push({ key: 'banlist', label: `Banlist: ${BANLIST_LABEL_MAP.get(f.banlist) || f.banlist}` });
  }

  if (chips.length === 0) {
    bar.style.display = 'none';
    bar.innerHTML = '';
    return;
  }

  bar.style.display = 'flex';
  bar.innerHTML = `
    ${chips
      .map(
        (c) => `
      <button type="button" class="sv-active-chip" data-remove-filter="${escapeHtml(c.key)}">
        <span>${escapeHtml(c.label)}</span>
        <span class="sv-chip-x" aria-hidden="true">×</span>
      </button>`
      )
      .join('')}
    <button type="button" class="sv-reset-chip" data-remove-filter="__all__">Azzera tutto</button>
  `;
}

function renderPresetsAndRecent() {
  if (!rootEl) return;
  const wrap = rootEl.querySelector('#sv-presets-wrap');
  if (!wrap) return;

  const active = hasAnyQueryOrFilter();
  const recents = loadRecentSearches();

  // When searching, keep quick presets sleek & single-row scrollable above results; when idle, show full showcase + recents
  if (active) {
    wrap.innerHTML = `
      <div class="sv-chips-scroll sv-horizontal-mobile" aria-label="Ricerche rapide">
        ${QUICK_PRESETS.map(
          (p) => `
          <button type="button" class="sv-preset-chip" data-preset="${escapeHtml(p.id)}">
            <span>${p.icon}</span>
            <span>${escapeHtml(p.label)}</span>
          </button>`
        ).join('')}
      </div>
    `;
    return;
  }

  wrap.innerHTML = `
    <div class="sv-section-kicker"><span>⚡ Ricerche Rapide</span></div>
    <div class="sv-chips-scroll" aria-label="Preset di ricerca rapida">
      ${QUICK_PRESETS.map(
        (p) => `
        <button type="button" class="sv-preset-chip" data-preset="${escapeHtml(p.id)}">
          <span>${p.icon}</span>
          <span>${escapeHtml(p.label)}</span>
        </button>`
      ).join('')}
    </div>
    ${
      recents.length > 0
        ? `
      <div class="sv-section-kicker" style="margin-top:4px">
        <span>🕒 Ultime ricerche</span>
        <button type="button" class="btn btn-ghost btn-sm" id="sv-clear-recents" style="padding:2px 6px;font-size:11px">Pulisci</button>
      </div>
      <div class="sv-chips-scroll" aria-label="Ricerche recenti">
        ${recents
          .map(
            (r, idx) => `
          <button type="button" class="sv-recent-chip" data-recent-idx="${idx}">
            <span>↺</span>
            <span>${escapeHtml(r.label)}</span>
          </button>`
          )
          .join('')}
      </div>
    `
        : ''
    }
  `;
}

function renderCardTileHtml(card) {
  const id = card.id;
  const qty = store.getCardTotalQty(id);
  const isOwned = qty > 0;
  const nameIt = getCardDisplayName(card);
  const nameEn = getCardEnglishSubtitle(card);
  const matchedSet = findMatchingSetEntry(card);
  const priceEur = getCardPriceEur(card, matchedSet);
  const imgUrl = getCardImageUrl(id, 'small');
  const fallbackUrl = getDirectCardImageUrl(id, 'small');
  const statsHtml = formatCardQuickStats(card);
  const folderPillsHtml = renderTileFolderPillsHtml(card);

  let matchBadgeHtml = '';
  if (matchedSet && (state.detectedCodeInfo?.type === 'setcode' || state.filters.setName || state.filters.rarity)) {
    const rInfo = getRarityInfo(matchedSet.set_rarity);
    matchBadgeHtml = `<span class="sv-tile-match-badge" title="${escapeHtml(matchedSet.set_name || '')}">${escapeHtml(matchedSet.set_code || '')} · ${escapeHtml(rInfo.short)}</span>`;
  }

  return `
    <article class="ygo-tile ${isOwned ? 'is-owned' : 'is-missing'}" data-card-id="${escapeHtml(id)}" role="button" tabindex="0" aria-label="${escapeHtml(nameIt)}">
      <div class="sv-tile-media">
        <img
          src="${escapeHtml(imgUrl)}"
          data-fallback="${escapeHtml(fallbackUrl)}"
          alt="${escapeHtml(nameIt)}"
          loading="lazy"
          decoding="async"
          onerror="if(this.dataset.fallback && this.src !== this.dataset.fallback){this.src=this.dataset.fallback;this.dataset.fallback='';}"
        />
        <span class="sv-tile-owned-pill qty-badge${isOwned ? '' : ' is-empty'}" data-owned-pill="${escapeHtml(id)}">✓ ${qty}x</span>
        ${matchBadgeHtml}
      </div>
      <div class="sv-tile-body">
        <div class="sv-tile-name">${escapeHtml(nameIt)}</div>
        ${nameEn ? `<div class="sv-tile-en">${escapeHtml(nameEn)}</div>` : ''}
        <div class="sv-tile-stats">${statsHtml}</div>
        <div class="sv-tile-folders" data-folder-bar="${escapeHtml(id)}"${folderPillsHtml ? '' : ' hidden'}>${folderPillsHtml}</div>
        <div class="sv-tile-footer">
          <span class="sv-tile-price">${priceEur > 0 ? escapeHtml(formatEur(priceEur)) : '—'}</span>
          <div class="qty-stepper" data-stepper="${escapeHtml(id)}">
            <button type="button" class="qty-btn" data-action="dec" data-card-id="${escapeHtml(id)}" aria-label="Rimuovi una copia"${qty <= 0 ? ' disabled' : ''}>−</button>
            <span class="sv-stepper-qty" data-qty-val="${escapeHtml(id)}" style="min-width:18px;text-align:center;font-size:12px;font-weight:700">${qty}</span>
            <button type="button" class="qty-btn" data-action="inc" data-card-id="${escapeHtml(id)}" aria-label="Aggiungi una copia">+</button>
          </div>
        </div>
      </div>
    </article>
  `;
}

function renderResults({ append = false } = {}) {
  if (!rootEl) return;
  const resultsBar = rootEl.querySelector('#sv-results-bar');
  const resultsCount = rootEl.querySelector('#sv-results-count');
  const area = rootEl.querySelector('#sv-results-area');
  if (!area) return;

  teardownSentinelObserver();

  if (state.isLoading && !append) {
    if (resultsBar) resultsBar.style.display = 'none';
    area.innerHTML = `
      <div class="card-grid" aria-busy="true" aria-label="Caricamento carte">
        ${Array.from({ length: 12 })
          .map(() => `<div class="skeleton sv-skeleton-card"></div>`)
          .join('')}
      </div>
    `;
    return;
  }

  if (state.error) {
    if (resultsBar) resultsBar.style.display = 'none';
    area.innerHTML = `
      <div class="empty-state panel">
        <div style="font-size:32px;margin-bottom:8px">⚠️</div>
        <h3 style="margin:0 0 6px">Errore durante la ricerca</h3>
        <p style="margin:0 0 14px;color:var(--text-secondary)">${escapeHtml(state.error)}</p>
        <button type="button" class="btn btn-primary btn-sm" id="sv-retry-btn">Riprova</button>
      </div>
    `;
    return;
  }

  if (!state.hasSearched && !hasAnyQueryOrFilter()) {
    if (resultsBar) resultsBar.style.display = 'none';
    area.innerHTML = `
      <div class="empty-state panel" style="text-align:center;padding:30px 18px">
        <div style="font-size:38px;margin-bottom:8px">🔎</div>
        <h3 style="margin:0 0 6px">Cerca nel Vault Yu-Gi-Oh!</h3>
        <p style="margin:0;color:var(--text-secondary);max-width:440px;margin-inline:auto;font-size:13px;line-height:1.5">
          Digita un nome in <strong>Italiano o Inglese</strong>, parole dell'effetto, un <strong>Codice Set</strong> (es. <code>RA01-IT008</code>, <code>LDD-I001</code>), un <strong>Passcode</strong> a 8 cifre, oppure combina i <strong>Filtri Dettagliati</strong>.
        </p>
      </div>
    `;
    return;
  }

  if (state.results.length === 0) {
    if (resultsBar) resultsBar.style.display = 'none';
    area.innerHTML = `
      <div class="empty-state panel" style="text-align:center;padding:30px 18px">
        <div style="font-size:36px;margin-bottom:8px">🃏</div>
        <h3 style="margin:0 0 6px">Nessuna carta trovata</h3>
        <p style="margin:0 0 14px;color:var(--text-secondary);font-size:13px">
          Prova a modificare la parola cercata oppure rimuovi uno dei filtri attivi.
        </p>
        <button type="button" class="btn btn-outline btn-sm" id="sv-empty-reset-btn">Azzera filtri</button>
      </div>
    `;
    return;
  }

  if (resultsBar && resultsCount) {
    resultsBar.style.display = 'flex';
    const shown = state.results.length;
    const tot = Math.max(state.total, shown);
    resultsCount.innerHTML = `Trovate <strong>${tot.toLocaleString('it-IT')}</strong> carte${shown < tot ? ` (mostrate ${shown})` : ''}`;
  }

  if (append) {
    const grid = area.querySelector('#sv-card-grid');
    if (grid) {
      const startIndex = Math.max(0, state.results.length - state.lastBatchLength);
      const fragmentHtml = state.results.slice(startIndex).map(renderCardTileHtml).join('');
      grid.insertAdjacentHTML('beforeend', fragmentHtml);
    }
    updateLoadMoreFooter(area);
    setupSentinelObserver();
    return;
  }

  area.innerHTML = `
    <div id="sv-card-grid" class="card-grid">
      ${state.results.map(renderCardTileHtml).join('')}
    </div>
    <div id="sv-load-more-wrap" class="sv-load-more-wrap"></div>
  `;

  updateLoadMoreFooter(area);
  setupSentinelObserver();
}

function updateLoadMoreFooter(area) {
  const wrap = area.querySelector('#sv-load-more-wrap');
  if (!wrap) return;

  if (!state.hasMore) {
    wrap.innerHTML =
      state.results.length > 12
        ? `<span style="font-size:12px;color:var(--text-muted)">Hai visualizzato tutte le ${state.results.length} carte.</span>`
        : '';
    return;
  }

  const remaining = Math.max(0, state.total - state.results.length);
  wrap.innerHTML = `
    <button type="button" class="btn btn-outline" id="sv-load-more-btn"${state.isLoadingMore ? ' disabled' : ''}>
      ${state.isLoadingMore ? 'Caricamento...' : `Carica altre carte${remaining > 0 ? ` (${remaining.toLocaleString('it-IT')} rimanenti)` : ''}`}
    </button>
    <div id="sv-sentinel" class="sv-sentinel" aria-hidden="true"></div>
  `;
}

function teardownSentinelObserver() {
  if (sentinelObserver) {
    sentinelObserver.disconnect();
    sentinelObserver = null;
  }
}

function setupSentinelObserver() {
  if (!rootEl || !state.hasMore || typeof IntersectionObserver === 'undefined') return;
  const sentinel = rootEl.querySelector('#sv-sentinel');
  if (!sentinel) return;

  sentinelObserver = new IntersectionObserver(
    (entries) => {
      if (entries.some((e) => e.isIntersecting) && !state.isLoading && !state.isLoadingMore && state.hasMore) {
        loadMoreResults();
      }
    },
    { rootMargin: '280px 0px' }
  );
  sentinelObserver.observe(sentinel);
}

function refreshVisibleOwnedBadges() {
  if (!rootEl) return;
  const tiles = rootEl.querySelectorAll('.ygo-tile[data-card-id]');
  for (const tile of tiles) {
    const id = tile.dataset.cardId;
    const qty = store.getCardTotalQty(Number(id) || id);
    const isOwned = qty > 0;
    tile.classList.toggle('is-owned', isOwned);
    tile.classList.toggle('is-missing', !isOwned);

    const pill = tile.querySelector('[data-owned-pill]');
    if (pill) {
      pill.textContent = `✓ ${qty}x`;
      pill.classList.toggle('is-empty', !isOwned);
    }
    const qtyEl = tile.querySelector('[data-qty-val]');
    if (qtyEl) qtyEl.textContent = String(qty);

    const decBtn = tile.querySelector('button[data-action="dec"]');
    if (decBtn) decBtn.disabled = qty <= 0;

    const folderBar = tile.querySelector('[data-folder-bar]');
    if (folderBar) {
      const card = cardMap.get(String(id));
      const html = card ? renderTileFolderPillsHtml(card) : '';
      folderBar.innerHTML = html;
      folderBar.hidden = !html;
    }
  }
}

async function executeSearch({ saveRecent = true } = {}) {
  const seq = ++requestSeq;
  state.error = null;
  state.lookupMode = false;
  state.lookupAllMatches = [];

  if (!hasAnyQueryOrFilter()) {
    state.hasSearched = false;
    state.results = [];
    state.total = 0;
    state.offset = 0;
    state.hasMore = false;
    state.isLoading = false;
    cardMap.clear();
    renderResults();
    return;
  }

  state.hasSearched = true;
  state.isLoading = true;
  state.offset = 0;
  renderResults();

  try {
    const codeInfo = detectCodeOrPasscode(state.filters.q);
    let data = [];
    let total = 0;

    if (codeInfo && typeof api.lookupByCodeOrPasscode === 'function') {
      try {
        const direct = await api.lookupByCodeOrPasscode(codeInfo.raw);
        if (seq !== requestSeq) return;
        const directArr = Array.isArray(direct) ? direct : Array.isArray(direct?.data) ? direct.data : [];
        if (directArr.length > 0) {
          const filtered = sortCardsLocally(applyClientFiltersToLookup(directArr, state.filters), state.filters.sort);
          state.lookupMode = true;
          state.lookupAllMatches = filtered;
          total = filtered.length;
          data = filtered.slice(0, PAGE_SIZE);
        }
      } catch {
        // Fallback to standard searchCards below
      }
    }

    if (!state.lookupMode) {
      const payload = buildApiFilterPayload(0);
      const res = await api.searchCards(payload);
      if (seq !== requestSeq) return;

      if (Array.isArray(res)) {
        data = res.slice(0, PAGE_SIZE);
        total = res.length;
      } else {
        data = Array.isArray(res?.data) ? res.data : [];
        total = Number(res?.total ?? data.length);
      }
    }

    cardMap.clear();
    for (const c of data) {
      if (c && c.id != null) cardMap.set(String(c.id), c);
    }

    state.results = data;
    state.lastBatchLength = data.length;
    state.total = total;
    state.offset = data.length;
    state.hasMore = data.length < total;
    state.isLoading = false;

    if (saveRecent && data.length > 0) {
      saveRecentSearch(state.filters);
      renderPresetsAndRecent();
    }

    renderResults({ append: false });
  } catch (err) {
    if (seq !== requestSeq) return;
    state.isLoading = false;
    state.error = err?.message || 'Impossibile completare la ricerca. Verifica la connessione.';
    renderResults();
  }
}

async function loadMoreResults() {
  if (state.isLoading || state.isLoadingMore || !state.hasMore) return;
  const seq = requestSeq;
  state.isLoadingMore = true;
  updateLoadMoreFooter(rootEl.querySelector('#sv-results-area'));

  try {
    let nextBatch = [];
    if (state.lookupMode) {
      nextBatch = state.lookupAllMatches.slice(state.offset, state.offset + PAGE_SIZE);
    } else {
      const payload = buildApiFilterPayload(state.offset);
      const res = await api.searchCards(payload);
      if (seq !== requestSeq) return;
      nextBatch = Array.isArray(res) ? res : Array.isArray(res?.data) ? res.data : [];
      if (!Array.isArray(res) && res?.total != null) {
        state.total = Number(res.total);
      }
    }

    // Deduplicate against already loaded cards
    const existingIds = new Set(state.results.map((c) => String(c.id)));
    const fresh = [];
    for (const c of nextBatch) {
      if (c && c.id != null && !existingIds.has(String(c.id))) {
        existingIds.add(String(c.id));
        cardMap.set(String(c.id), c);
        fresh.push(c);
      }
    }

    state.results = [...state.results, ...fresh];
    state.lastBatchLength = fresh.length;
    state.offset += nextBatch.length;
    state.hasMore = nextBatch.length >= PAGE_SIZE && state.results.length < state.total;
    state.isLoadingMore = false;

    renderResults({ append: fresh.length > 0 });
  } catch (err) {
    if (seq !== requestSeq) return;
    state.isLoadingMore = false;
    showToast(err?.message || 'Errore nel caricamento di altre carte', 'error');
    updateLoadMoreFooter(rootEl.querySelector('#sv-results-area'));
  }
}

function scheduleSearch({ immediate = false } = {}) {
  if (debounceTimer) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
  syncControlsFromState();
  if (immediate) {
    executeSearch();
  } else {
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      executeSearch();
    }, DEBOUNCE_MS);
  }
}

function resetAllFilters({ keepQuery = false } = {}) {
  const prevQ = keepQuery ? state.filters.q : '';
  state.filters = createDefaultFilters();
  state.filters.q = prevQ;
  scheduleSearch({ immediate: true });
}

function removeSingleFilter(key) {
  const f = state.filters;
  if (key === '__all__') {
    resetAllFilters({ keepQuery: true });
    return;
  }
  if (key === 'ownedFilter') f.ownedFilter = 'all';
  else if (key === 'level') {
    f.levelMin = '';
    f.levelMax = '';
  } else if (key === 'atk') {
    f.atkMin = '';
    f.atkMax = '';
  } else if (key === 'def') {
    f.defMin = '';
    f.defMax = '';
  } else if (key === 'price') {
    f.priceMin = '';
    f.priceMax = '';
  } else if (key in f) {
    f[key] = '';
  }
  scheduleSearch({ immediate: true });
}

async function handleQuickQuantityChange(cardId, delta) {
  const card = cardMap.get(String(cardId));
  if (!card) return;

  try {
    const preferredSet = findMatchingSetEntry(card);
    if (delta > 0) {
      await store.adjustCard({
        card,
        setEntry: preferredSet,
        quantityDelta: 1,
      });
      showToast(`+1 ${getCardDisplayName(card)}`, 'success', 1800);
    } else {
      // Decrement matching owned variant first so "-" always works reliably
      const variants = store.getCardVariants(card.id) || [];
      if (!variants.length) return;

      let target = null;
      if (preferredSet) {
        target = variants.find(
          (v) =>
            (v.setName || v.set_name) === preferredSet.set_name &&
            (!preferredSet.set_code || (v.setCode || v.set_code) === preferredSet.set_code)
        );
      }
      if (!target) {
        target = variants[0];
      }
      const targetSetEntry =
        (target.setName || target.set_name)
          ? {
              set_name: target.setName ?? target.set_name,
              set_code: target.setCode ?? target.set_code ?? '',
              set_rarity: target.rarity ?? target.set_rarity ?? 'Common',
              set_price: target.setPrice ?? target.set_price ?? 0,
            }
          : null;

      await store.adjustCard({
        card,
        setEntry: targetSetEntry,
        quantityDelta: -1,
        condition: target.condition || 'NM',
        edition: target.edition || '1st',
        language: target.language || 'IT',
        notes: target.notes || '',
      });
      showToast(`−1 ${getCardDisplayName(card)}`, 'info', 1800);
    }
  } catch (err) {
    showToast(err?.message || 'Errore aggiornamento collezione', 'error');
  }
}

function bindEvents() {
  if (!rootEl) return;

  // Omnibox input
  const omnibox = rootEl.querySelector('#sv-omnibox');
  if (omnibox) {
    omnibox.addEventListener('input', (e) => {
      state.filters.q = e.target.value;
      scheduleSearch({ immediate: false });
    });
    omnibox.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        state.filters.q = e.target.value;
        scheduleSearch({ immediate: true });
        omnibox.blur();
      }
    });
  }

  // Clear omnibox
  rootEl.querySelector('#sv-clear-q')?.addEventListener('click', () => {
    state.filters.q = '';
    scheduleSearch({ immediate: true });
    rootEl.querySelector('#sv-omnibox')?.focus();
  });

  // Toggle filters panel
  rootEl.querySelector('#sv-toggle-filters')?.addEventListener('click', () => {
    state.filtersOpen = !state.filtersOpen;
    if (state.filtersOpen) loadDatalistMetadata();
    syncControlsFromState();
  });

  rootEl.querySelector('#sv-close-filters')?.addEventListener('click', () => {
    state.filtersOpen = false;
    syncControlsFromState();
  });

  rootEl.querySelector('#sv-apply-close-btn')?.addEventListener('click', () => {
    state.filtersOpen = false;
    syncControlsFromState();
    if (hasAnyQueryOrFilter()) {
      executeSearch();
    }
  });

  rootEl.querySelector('#sv-reset-all-btn')?.addEventListener('click', () => {
    resetAllFilters({ keepQuery: false });
  });

  // Owned segmented pills
  rootEl.querySelector('#sv-owned-pills')?.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-owned]');
    if (!btn) return;
    state.filters.ownedFilter = btn.dataset.owned;
    scheduleSearch({ immediate: true });
  });

  // Attribute chips
  rootEl.querySelector('#sv-attr-chips')?.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-attr]');
    if (!btn) return;
    const attr = btn.dataset.attr;
    state.filters.attribute = state.filters.attribute === attr ? '' : attr;
    scheduleSearch({ immediate: true });
  });

  // Select controls (immediate search)
  const bindSelect = (sel, key, onBefore) => {
    rootEl.querySelector(sel)?.addEventListener('change', (e) => {
      state.filters[key] = e.target.value;
      if (onBefore) onBefore(e.target.value);
      scheduleSearch({ immediate: true });
    });
  };

  bindSelect('#sv-category', 'category', (cat) => {
    if (cat === 'Spell Card' && state.filters.race && !SPELL_SUBTYPES.includes(state.filters.race)) {
      state.filters.race = '';
    } else if (cat === 'Trap Card' && state.filters.race && !TRAP_SUBTYPES.includes(state.filters.race)) {
      state.filters.race = '';
    } else if (
      cat &&
      cat !== 'Spell Card' &&
      cat !== 'Trap Card' &&
      state.filters.race &&
      SPELL_TRAP_RACES_IT.some((r) => r.value === state.filters.race)
    ) {
      state.filters.race = '';
    }
  });
  bindSelect('#sv-race', 'race');
  bindSelect('#sv-rarity', 'rarity');
  bindSelect('#sv-banlist', 'banlist');
  bindSelect('#sv-sort', 'sort');

  // Numeric & autocomplete inputs (debounced search)
  const bindInput = (sel, key) => {
    const el = rootEl.querySelector(sel);
    if (!el) return;
    el.addEventListener('input', (e) => {
      state.filters[key] = e.target.value;
      scheduleSearch({ immediate: false });
    });
    el.addEventListener('change', (e) => {
      state.filters[key] = e.target.value;
      scheduleSearch({ immediate: true });
    });
  };

  bindInput('#sv-level-min', 'levelMin');
  bindInput('#sv-level-max', 'levelMax');
  bindInput('#sv-scale', 'scale');
  bindInput('#sv-atk-min', 'atkMin');
  bindInput('#sv-atk-max', 'atkMax');
  bindInput('#sv-def-min', 'defMin');
  bindInput('#sv-def-max', 'defMax');
  bindInput('#sv-archetype', 'archetype');
  bindInput('#sv-setname', 'setName');
  bindInput('#sv-price-min', 'priceMin');
  bindInput('#sv-price-max', 'priceMax');

  // Active chips removal
  rootEl.querySelector('#sv-active-chips')?.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-remove-filter]');
    if (!btn) return;
    removeSingleFilter(btn.dataset.removeFilter);
  });

  // Quick presets & recent searches delegation
  rootEl.querySelector('#sv-presets-wrap')?.addEventListener('click', (e) => {
    if (e.target.closest('#sv-clear-recents')) {
      clearRecentSearches();
      return;
    }
    const presetBtn = e.target.closest('button[data-preset]');
    if (presetBtn) {
      const preset = QUICK_PRESETS.find((p) => p.id === presetBtn.dataset.preset);
      if (preset) {
        runExternalSearch(preset.params);
      }
      return;
    }
    const recentBtn = e.target.closest('button[data-recent-idx]');
    if (recentBtn) {
      const recents = loadRecentSearches();
      const chosen = recents[Number(recentBtn.dataset.recentIdx)];
      if (chosen?.params) {
        runExternalSearch(chosen.params);
      }
    }
  });

  // Delegated clicks inside results area (card tap, +/- stepper, load more, retry, reset)
  rootEl.querySelector('#sv-results-area')?.addEventListener('click', (e) => {
    if (e.target.closest('#sv-load-more-btn')) {
      loadMoreResults();
      return;
    }
    if (e.target.closest('#sv-retry-btn')) {
      executeSearch();
      return;
    }
    if (e.target.closest('#sv-empty-reset-btn')) {
      resetAllFilters({ keepQuery: false });
      return;
    }

    const actionBtn = e.target.closest('button[data-action][data-card-id]');
    if (actionBtn) {
      e.stopPropagation();
      const delta = actionBtn.dataset.action === 'inc' ? 1 : -1;
      handleQuickQuantityChange(actionBtn.dataset.cardId, delta);
      return;
    }

    const tile = e.target.closest('.ygo-tile[data-card-id]');
    if (tile) {
      const card = cardMap.get(String(tile.dataset.cardId));
      if (card) {
        const matchedSet = findMatchingSetEntry(card);
        openCardModal(card, {
          preferredSetName: state.filters.setName || matchedSet?.set_name || null,
          preferredSetCode: state.detectedCodeInfo?.type === 'setcode' ? state.detectedCodeInfo.raw : matchedSet?.set_code || null,
          preferredRarity: state.filters.rarity || matchedSet?.set_rarity || null,
        });
      }
    }
  });

  // Keyboard accessibility on tiles
  rootEl.querySelector('#sv-results-area')?.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    if (e.target.closest('button')) return;
    const tile = e.target.closest('.ygo-tile[data-card-id]');
    if (!tile) return;
    e.preventDefault();
    const card = cardMap.get(String(tile.dataset.cardId));
    if (card) openCardModal(card);
  });
}

export function runExternalSearch(params = {}) {
  if (!params || typeof params !== 'object') return;

  // Deduplicate rapid identical calls (e.g. if both app.js and NAVIGATE bus invoke this)
  const serialized = JSON.stringify(params);
  const now = Date.now();
  if (serialized === lastExternalKey && now - lastExternalTs < 180) {
    return;
  }
  lastExternalKey = serialized;
  lastExternalTs = now;

  const next = createDefaultFilters();
  for (const key of Object.keys(next)) {
    if (params[key] !== undefined && params[key] !== null) {
      next[key] = String(params[key]);
    }
  }
  // Support common aliases like `query` or `set`
  if (params.query != null && !next.q) next.q = String(params.query);
  if (params.set != null && !next.setName) next.setName = String(params.set);

  state.filters = next;
  state.filtersOpen = false;
  if (rootEl) {
    syncControlsFromState();
    executeSearch();
  }
}

export function initSearchView(containerEl) {
  if (!containerEl) return;

  // Clean up previous subscriptions if re-initialized
  for (const unsub of busUnsubs) {
    try {
      unsub();
    } catch {
      // ignore
    }
  }
  busUnsubs = [];
  teardownSentinelObserver();

  rootEl = containerEl;
  injectStylesOnce();
  renderShell();
  bindEvents();
  syncControlsFromState();
  renderResults();

  // Warm up autocomplete datalists in background when idle
  if (typeof requestIdleCallback === 'function') {
    requestIdleCallback(() => loadDatalistMetadata());
  } else {
    setTimeout(() => loadDatalistMetadata(), 900);
  }

  busUnsubs.push(
    vaultBus.on(VAULT_EVENTS.COLLECTION_UPDATED, () => {
      refreshVisibleOwnedBadges();
    })
  );

  busUnsubs.push(
    vaultBus.on(VAULT_EVENTS.FOLDERS_UPDATED, () => {
      refreshVisibleOwnedBadges();
    })
  );

  busUnsubs.push(
    vaultBus.on(VAULT_EVENTS.NAVIGATE, (detail) => {
      if (detail?.tabId === 'search' && detail?.params && Object.keys(detail.params).length > 0) {
        runExternalSearch(detail.params);
      }
    })
  );
}
