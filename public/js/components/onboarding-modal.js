/**
 * Alfredo's Collection — Personalized Welcome Interview & Set Folders Picker
 * Dedicated, non-destructive onboarding wizard for Alfredo:
 *  - Preserves 100% of existing cards in local storage & pre-selects their sets
 *  - Mode 'interview': 3-step guided setup (Preferences -> Set Folders -> Ready)
 *  - Mode 'add-folders': Direct jump to Step 2 to add/manage Set Folders anytime
 */

import { api } from '../api.js';
import { store } from '../store.js';
import {
  VAULT_EVENTS,
  vaultBus,
  showToast,
  navigateTo,
  normalizeSetCode,
  escapeHtml,
} from '../contracts.js';

const STYLE_ID = 'onboarding-wizard-styles';
const PAGE_CHUNK_SIZE = 72;

// Curated iconic / fan-favorite Yu-Gi-Oh! set prefixes (ordered by collector prestige)
const ICONIC_SET_CODES = [
  'LOB', 'MRD', 'MRL', 'SRL', 'PSV', 'LON', 'LOD', 'PGD', 'MFC', 'DCR', 'IOC', 'AST',
  'SDK', 'SDY', 'SDJ', 'SDP',
  'RA01', 'RA02', 'RA03', 'RA04',
  'MP24', 'MP23', 'MP22', 'MP21',
  'INFO', 'ROTA', 'BLTR', 'SUDA', 'LEDE', 'PHNI', 'AGOV', 'DUNE',
  'BLCR', 'BLMR', 'MAMA', 'GFP2', 'MAZE', 'TN23', 'RC04', '25TH',
];

const ICONIC_CODE_RANK = new Map(ICONIC_SET_CODES.map((code, idx) => [code, idx]));

const ICONIC_NAME_PATTERNS = [
  'legend of blue eyes',
  'metal raiders',
  'spell ruler',
  'magic ruler',
  "pharaoh's servant",
  'labyrinth of nightmare',
  'invasion of chaos',
  'rarity collection',
  'quarter century',
  '25th anniversary',
  'infinite forbidden',
  'rage of the abyss',
  'battles of legend',
  'duelist nexus',
  'age of overlord',
];

// Bidirectional legacy / regional prefix aliases (e.g. LDD <-> LOB, SDM <-> MRL <-> SRL)
const EXTRA_PREFIX_ALIASES = {
  LOB: ['LOB', 'LDD'],
  LDD: ['LOB', 'LDD'],
  MRD: ['MRD', 'PMT'],
  PMT: ['MRD', 'PMT'],
  MRL: ['MRL', 'SRL', 'SDM'],
  SRL: ['SRL', 'MRL', 'SDM'],
  SDM: ['MRL', 'SRL', 'SDM'],
  PSV: ['PSV', 'SDF'],
  SDF: ['PSV', 'SDF'],
  LON: ['LON', 'LDI'],
  LDI: ['LON', 'LDI'],
  LOD: ['LOD', 'EOT'],
  EOT: ['LOD', 'EOT'],
};

const GOAL_OPTIONS = [
  {
    id: 'unique',
    icon: '🃏',
    title: 'Set Base (1x)',
    desc: '1 copia per ogni carta unica del set',
    badge: 'Consigliato',
  },
  {
    id: 'master',
    icon: '✨',
    title: 'Master Set',
    desc: 'Tutte le rarità/stampe di ogni carta',
    badge: '',
  },
  {
    id: 'playset',
    icon: '🔥',
    title: 'Playset (3x)',
    desc: '3 copie per ogni carta del set',
    badge: '',
  },
];

const LANGUAGE_OPTIONS = [
  { code: 'IT', flag: '🇮🇹', label: 'Italiano' },
  { code: 'EN', flag: '🇬🇧', label: 'Inglese' },
  { code: 'JP', flag: '🇯🇵', label: 'Giapponese' },
];

const EDITION_OPTIONS = [
  { code: '1st', label: '1ª Edizione' },
  { code: 'Unl', label: 'Unlimited' },
];

const CATEGORY_CHIPS = [
  { id: 'iconic', label: '⭐ Più Amati / Iconici' },
  { id: 'vintage', label: '🏛️ Vintage Classici' },
  { id: 'rarity', label: '✨ 25th & Rarity Collection' },
  { id: 'tin', label: '📦 Mega-Tin' },
  { id: 'recent', label: '🆕 Uscite Recenti' },
  { id: 'all', label: '📚 Tutti i Set' },
];

// --- Module State ---

let mountRoot = null;
let busUnsub = null;
let keydownBound = false;
let isOpen = false;
let isSaving = false;

let currentMode = 'interview'; // 'interview' | 'add-folders'
let currentStep = 1; // 1 | 2 | 3

let draftGoal = 'unique';
let draftLanguage = 'IT';
let draftEdition = '1st';
let draftCondition = 'NM';

/** @type {Map<string, { setName: string, setCode: string, tcgDate: string, numOfCards: number, setImage: string, addedAt: number }>} */
let selectedFolders = new Map();

/** @type {Map<string, number>} setName.toLowerCase() -> count of owned copies */
let existingCountsByName = new Map();
/** @type {Map<string, number>} normalized prefix -> count of owned copies (fallback) */
let existingCountsByPrefix = new Map();
let existingStats = { totalCopies: 0, uniqueEntries: 0, setsCount: 0 };

let allSets = [];
let setsLoading = false;
let setsError = '';
let setsFetchPromise = null;
let latestSetYear = new Date().getFullYear();

let searchQuery = '';
let activeCategory = 'iconic';
let visibleLimit = PAGE_CHUNK_SIZE;
let previousBodyOverflow = '';

// --- Scoped Millennium Vault Styles ---

function injectStylesOnce() {
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = `
    .ob-backdrop {
      position: fixed;
      inset: 0;
      z-index: 1050;
      background: rgba(5, 7, 13, 0.84);
      backdrop-filter: blur(12px);
      -webkit-backdrop-filter: blur(12px);
      display: flex;
      align-items: flex-end;
      justify-content: center;
      padding: 0;
      opacity: 0;
      pointer-events: none;
      transition: opacity 0.24s ease;
    }
    .ob-backdrop.is-open {
      opacity: 1;
      pointer-events: auto;
    }
    @media (min-width: 820px) {
      .ob-backdrop {
        align-items: center;
        padding: 20px;
      }
    }

    .ob-dialog {
      position: relative;
      width: 100%;
      height: 100dvh;
      max-height: 100dvh;
      background:
        radial-gradient(ellipse 95% 42% at 50% -8%, rgba(230, 184, 76, 0.14), transparent 62%),
        radial-gradient(ellipse 70% 35% at 100% 100%, rgba(16, 185, 129, 0.08), transparent 60%),
        var(--bg-base, #090b10);
      color: var(--text-primary, #f1f5f9);
      display: flex;
      flex-direction: column;
      overflow: hidden;
      transform: translateY(20px);
      transition: transform 0.26s cubic-bezier(0.22, 1, 0.36, 1);
      padding-top: var(--safe-top, env(safe-area-inset-top, 0px));
    }
    .ob-backdrop.is-open .ob-dialog {
      transform: translateY(0);
    }
    @media (min-width: 820px) {
      .ob-dialog {
        width: min(860px, 95vw);
        height: min(840px, 90vh);
        max-height: 90vh;
        border-radius: 22px;
        border: 1px solid var(--border-gold, rgba(230, 184, 76, 0.42));
        box-shadow: 0 28px 72px rgba(0, 0, 0, 0.72), 0 0 36px rgba(230, 184, 76, 0.12);
        padding-top: 0;
        transform: scale(0.97) translateY(10px);
      }
      .ob-backdrop.is-open .ob-dialog {
        transform: scale(1) translateY(0);
      }
    }

    /* Top Chrome / Stepper */
    .ob-topbar {
      flex-shrink: 0;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 12px 16px;
      border-bottom: 1px solid var(--border-subtle, rgba(148, 163, 184, 0.14));
      background: rgba(17, 22, 34, 0.78);
      backdrop-filter: blur(12px);
      -webkit-backdrop-filter: blur(12px);
    }
    @media (min-width: 820px) {
      .ob-topbar {
        padding: 14px 24px;
      }
    }

    .ob-stepper {
      display: flex;
      align-items: center;
      gap: 6px;
      flex: 1;
      min-width: 0;
    }
    .ob-step-pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 5px 10px;
      border-radius: 999px;
      border: 1px solid var(--border-subtle, rgba(148, 163, 184, 0.14));
      background: rgba(255, 255, 255, 0.03);
      color: var(--text-secondary, #a2b1c7);
      font-size: 0.76rem;
      font-weight: 600;
      white-space: nowrap;
      transition: all 0.18s ease;
    }
    .ob-step-pill[disabled] {
      cursor: default;
      opacity: 0.6;
    }
    .ob-step-pill.is-active {
      border-color: var(--border-gold, rgba(230, 184, 76, 0.52));
      background: rgba(230, 184, 76, 0.16);
      color: var(--gold-bright, #f7d774);
    }
    .ob-step-pill.is-done {
      border-color: rgba(16, 185, 129, 0.45);
      background: rgba(16, 185, 129, 0.14);
      color: #6ee7b7;
    }
    .ob-step-num {
      width: 18px;
      height: 18px;
      border-radius: 50%;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      font-size: 0.7rem;
      font-weight: 800;
      background: rgba(255, 255, 255, 0.1);
    }
    .ob-step-pill.is-active .ob-step-num {
      background: var(--gold, #e6b84c);
      color: #111622;
    }
    .ob-step-pill.is-done .ob-step-num {
      background: var(--emerald, #10b981);
      color: #071912;
    }
    .ob-step-label {
      display: none;
    }
    @media (min-width: 480px) {
      .ob-step-label {
        display: inline;
      }
    }
    .ob-step-sep {
      width: 14px;
      height: 1px;
      background: var(--border-subtle, rgba(148, 163, 184, 0.2));
      flex-shrink: 0;
    }

    .ob-topbar-title {
      font-family: var(--font-display, 'Cinzel', serif);
      font-weight: 700;
      font-size: 0.98rem;
      color: var(--gold-bright, #f7d774);
      display: flex;
      align-items: center;
      gap: 8px;
      min-width: 0;
    }

    .ob-close-btn {
      width: 36px;
      height: 36px;
      border-radius: 10px;
      border: 1px solid var(--border-subtle, rgba(148, 163, 184, 0.2));
      background: rgba(255, 255, 255, 0.04);
      color: var(--text-secondary, #a2b1c7);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      font-size: 1.05rem;
      flex-shrink: 0;
      transition: background 0.15s ease, color 0.15s ease, border-color 0.15s ease;
    }
    .ob-close-btn:hover {
      background: rgba(255, 255, 255, 0.1);
      color: var(--text-primary, #f1f5f9);
      border-color: rgba(230, 184, 76, 0.45);
    }

    /* Scrollable Body */
    .ob-body {
      flex: 1;
      overflow-y: auto;
      -webkit-overflow-scrolling: touch;
      padding: 18px 16px 24px;
      display: flex;
      flex-direction: column;
      gap: 18px;
    }
    @media (min-width: 820px) {
      .ob-body {
        padding: 24px 28px 28px;
        gap: 20px;
      }
    }

    .ob-body-step2 {
      padding-bottom: 16px;
      gap: 12px;
    }

    /* Hero Header */
    .ob-hero {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .ob-badge-gold {
      align-self: flex-start;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 5px 12px;
      border-radius: 999px;
      font-size: 0.78rem;
      font-weight: 700;
      letter-spacing: 0.03em;
      color: var(--gold-bright, #f7d774);
      background: linear-gradient(135deg, rgba(230, 184, 76, 0.2), rgba(230, 184, 76, 0.08));
      border: 1px solid rgba(230, 184, 76, 0.45);
      box-shadow: 0 0 18px rgba(230, 184, 76, 0.14);
    }
    .ob-title {
      margin: 0;
      font-family: var(--font-display, 'Cinzel', Georgia, serif);
      font-size: clamp(1.32rem, 4.6vw, 1.85rem);
      font-weight: 800;
      line-height: 1.2;
      letter-spacing: 0.01em;
      background: linear-gradient(135deg, #fff8df 10%, var(--gold-bright, #f7d774) 55%, var(--gold, #e6b84c));
      -webkit-background-clip: text;
      background-clip: text;
      color: transparent;
    }
    .ob-subtitle {
      margin: 0;
      font-size: 0.94rem;
      color: var(--text-secondary, #a2b1c7);
      line-height: 1.5;
    }

    /* Emerald Preservation Banner */
    .ob-shield-banner {
      display: flex;
      align-items: flex-start;
      gap: 12px;
      padding: 13px 15px;
      border-radius: 14px;
      background: linear-gradient(135deg, rgba(16, 185, 129, 0.16), rgba(16, 185, 129, 0.07));
      border: 1px solid rgba(16, 185, 129, 0.48);
      box-shadow: 0 0 22px rgba(16, 185, 129, 0.12);
      color: #d1fae5;
      font-size: 0.9rem;
      line-height: 1.45;
    }
    .ob-shield-banner strong {
      color: #ffffff;
      font-weight: 800;
    }
    .ob-shield-icon {
      font-size: 1.3rem;
      line-height: 1.1;
      flex-shrink: 0;
      margin-top: 1px;
    }

    /* Question Blocks */
    .ob-section {
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .ob-section-label {
      margin: 0;
      font-size: 0.95rem;
      font-weight: 700;
      color: var(--text-primary, #f1f5f9);
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .ob-section-num {
      width: 22px;
      height: 22px;
      border-radius: 7px;
      background: rgba(230, 184, 76, 0.16);
      border: 1px solid rgba(230, 184, 76, 0.35);
      color: var(--gold-bright, #f7d774);
      font-size: 0.75rem;
      font-weight: 800;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
    }

    /* Goal Cards Grid */
    .ob-goal-grid {
      display: grid;
      grid-template-columns: 1fr;
      gap: 10px;
    }
    @media (min-width: 640px) {
      .ob-goal-grid {
        grid-template-columns: repeat(3, 1fr);
      }
    }
    .ob-goal-card {
      position: relative;
      text-align: left;
      padding: 14px 15px;
      border-radius: 15px;
      border: 1px solid var(--border-subtle, rgba(148, 163, 184, 0.18));
      background: var(--bg-surface, #111622);
      display: flex;
      flex-direction: column;
      gap: 6px;
      transition: transform 0.15s ease, border-color 0.18s ease, background 0.18s ease, box-shadow 0.18s ease;
    }
    .ob-goal-card:hover {
      border-color: rgba(230, 184, 76, 0.45);
      background: var(--bg-elevated, #171e2e);
    }
    .ob-goal-card:active {
      transform: scale(0.985);
    }
    .ob-goal-card.is-selected {
      border-color: var(--gold, #e6b84c);
      background: linear-gradient(160deg, rgba(230, 184, 76, 0.16), rgba(17, 22, 34, 0.96));
      box-shadow: 0 0 0 1px rgba(230, 184, 76, 0.35), 0 8px 24px rgba(230, 184, 76, 0.14);
    }
    .ob-goal-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .ob-goal-title-wrap {
      display: flex;
      align-items: center;
      gap: 8px;
      font-weight: 700;
      font-size: 0.98rem;
      color: var(--text-primary, #f1f5f9);
    }
    .ob-goal-icon {
      font-size: 1.25rem;
      line-height: 1;
    }
    .ob-goal-rec {
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 0.68rem;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      background: rgba(16, 185, 129, 0.18);
      color: #6ee7b7;
      border: 1px solid rgba(16, 185, 129, 0.38);
    }
    .ob-goal-desc {
      font-size: 0.84rem;
      color: var(--text-secondary, #a2b1c7);
      line-height: 1.4;
    }
    .ob-goal-check {
      position: absolute;
      bottom: 12px;
      right: 12px;
      width: 22px;
      height: 22px;
      border-radius: 50%;
      border: 1.5px solid rgba(148, 163, 184, 0.35);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      font-size: 0.72rem;
      font-weight: 800;
      color: transparent;
      transition: all 0.15s ease;
    }
    .ob-goal-card.is-selected .ob-goal-check {
      background: var(--gold, #e6b84c);
      border-color: var(--gold-bright, #f7d774);
      color: #111622;
    }
    .ob-goal-card .ob-goal-desc {
      padding-right: 28px;
    }

    /* Pills for Language & Edition */
    .ob-prefs-grid {
      display: grid;
      grid-template-columns: 1fr;
      gap: 12px;
    }
    @media (min-width: 640px) {
      .ob-prefs-grid {
        grid-template-columns: 1.25fr 1fr;
      }
    }
    .ob-pref-box {
      padding: 13px 14px;
      border-radius: 14px;
      background: var(--bg-surface, #111622);
      border: 1px solid var(--border-subtle, rgba(148, 163, 184, 0.14));
      display: flex;
      flex-direction: column;
      gap: 9px;
    }
    .ob-pref-title {
      font-size: 0.78rem;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: var(--text-secondary, #a2b1c7);
    }
    .ob-pills-row {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
    }
    .ob-pill-btn {
      min-height: 40px;
      padding: 8px 14px;
      border-radius: 999px;
      border: 1px solid var(--border-subtle, rgba(148, 163, 184, 0.22));
      background: var(--bg-elevated, #171e2e);
      color: var(--text-secondary, #a2b1c7);
      font-size: 0.88rem;
      font-weight: 600;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      transition: all 0.16s ease;
    }
    .ob-pill-btn:hover {
      border-color: rgba(230, 184, 76, 0.45);
      color: var(--text-primary, #f1f5f9);
    }
    .ob-pill-btn.is-selected {
      border-color: var(--gold, #e6b84c);
      background: rgba(230, 184, 76, 0.18);
      color: var(--gold-bright, #f7d774);
      box-shadow: 0 0 14px rgba(230, 184, 76, 0.16);
    }

    /* Step 2 — Search & Category Chips */
    .ob-search-wrap {
      position: relative;
      display: flex;
      align-items: center;
    }
    .ob-search-icon {
      position: absolute;
      left: 14px;
      width: 18px;
      height: 18px;
      color: var(--text-secondary, #a2b1c7);
      pointer-events: none;
    }
    .ob-search-input {
      width: 100%;
      min-height: 46px;
      padding: 11px 42px 11px 42px;
      border-radius: 14px;
      border: 1px solid rgba(230, 184, 76, 0.34);
      background: var(--bg-input, #0d121d);
      color: var(--text-primary, #f1f5f9);
      font-size: 16px; /* Prevents iOS Safari zoom on focus */
      line-height: 1.3;
      outline: none;
      transition: border-color 0.16s ease, box-shadow 0.16s ease;
    }
    .ob-search-input::placeholder {
      color: var(--text-muted, #6b7c95);
    }
    .ob-search-input:focus {
      border-color: var(--gold-bright, #f7d774);
      box-shadow: 0 0 0 3px rgba(230, 184, 76, 0.16);
    }
    .ob-search-clear {
      position: absolute;
      right: 8px;
      width: 32px;
      height: 32px;
      border-radius: 999px;
      border: none;
      background: rgba(148, 163, 184, 0.16);
      color: var(--text-primary, #f1f5f9);
      font-size: 0.9rem;
      display: inline-flex;
      align-items: center;
      justify-content: center;
    }
    .ob-search-clear:hover {
      background: rgba(230, 184, 76, 0.26);
    }

    .ob-cats-scroll {
      display: flex;
      gap: 8px;
      overflow-x: auto;
      padding: 2px 0 4px;
      scrollbar-width: none;
      -webkit-overflow-scrolling: touch;
    }
    .ob-cats-scroll::-webkit-scrollbar {
      display: none;
    }
    .ob-cat-chip {
      flex-shrink: 0;
      min-height: 36px;
      padding: 7px 13px;
      border-radius: 999px;
      border: 1px solid var(--border-subtle, rgba(148, 163, 184, 0.18));
      background: var(--bg-surface, #111622);
      color: var(--text-secondary, #a2b1c7);
      font-size: 0.83rem;
      font-weight: 600;
      white-space: nowrap;
      transition: all 0.15s ease;
    }
    .ob-cat-chip:hover {
      border-color: rgba(230, 184, 76, 0.45);
      color: var(--text-primary, #f1f5f9);
    }
    .ob-cat-chip.is-active {
      border-color: var(--gold, #e6b84c);
      background: linear-gradient(135deg, rgba(230, 184, 76, 0.24), rgba(230, 184, 76, 0.1));
      color: var(--gold-bright, #f7d774);
    }

    .ob-results-meta {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      font-size: 0.8rem;
      color: var(--text-secondary, #a2b1c7);
    }
    .ob-results-hint {
      color: var(--gold-bright, #f7d774);
      font-weight: 600;
    }

    /* Set Rows / Cards */
    .ob-set-list {
      display: grid;
      grid-template-columns: 1fr;
      gap: 8px;
    }
    @media (min-width: 720px) {
      .ob-set-list {
        grid-template-columns: repeat(2, 1fr);
        gap: 10px;
      }
    }

    .ob-set-card {
      width: 100%;
      text-align: left;
      padding: 12px 13px;
      border-radius: 14px;
      border: 1px solid var(--border-subtle, rgba(148, 163, 184, 0.16));
      background: var(--bg-surface, #111622);
      display: flex;
      flex-direction: column;
      gap: 8px;
      transition: border-color 0.15s ease, background 0.15s ease, transform 0.12s ease, box-shadow 0.16s ease;
    }
    .ob-set-card:hover {
      border-color: rgba(230, 184, 76, 0.42);
      background: var(--bg-elevated, #171e2e);
    }
    .ob-set-card:active {
      transform: scale(0.99);
    }
    .ob-set-card.is-selected {
      border-color: rgba(16, 185, 129, 0.65);
      background: linear-gradient(150deg, rgba(16, 185, 129, 0.14), rgba(230, 184, 76, 0.08) 65%, var(--bg-surface, #111622));
      box-shadow: 0 0 0 1px rgba(16, 185, 129, 0.25), 0 6px 20px rgba(16, 185, 129, 0.1);
    }

    .ob-set-top {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 8px;
    }
    .ob-set-code-group {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px;
    }
    .ob-code-badge {
      display: inline-flex;
      align-items: center;
      padding: 2px 8px;
      border-radius: 7px;
      font-family: var(--font-mono, monospace);
      font-size: 0.74rem;
      font-weight: 700;
      letter-spacing: 0.04em;
      color: var(--gold-bright, #f7d774);
      background: rgba(230, 184, 76, 0.14);
      border: 1px solid rgba(230, 184, 76, 0.34);
    }
    .ob-owned-badge {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 0.72rem;
      font-weight: 700;
      color: #6ee7b7;
      background: rgba(16, 185, 129, 0.18);
      border: 1px solid rgba(16, 185, 129, 0.44);
    }
    .ob-set-name {
      font-size: 0.94rem;
      font-weight: 700;
      color: var(--text-primary, #f1f5f9);
      line-height: 1.3;
      word-break: break-word;
    }
    .ob-set-bottom {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      margin-top: auto;
      padding-top: 2px;
    }
    .ob-set-meta {
      font-size: 0.77rem;
      color: var(--text-secondary, #a2b1c7);
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
    }
    .ob-folder-pill {
      flex-shrink: 0;
      padding: 4px 10px;
      border-radius: 999px;
      font-size: 0.75rem;
      font-weight: 700;
      border: 1px solid rgba(230, 184, 76, 0.34);
      background: rgba(230, 184, 76, 0.08);
      color: var(--gold-bright, #f7d774);
      white-space: nowrap;
    }
    .ob-set-card.is-selected .ob-folder-pill {
      border-color: rgba(16, 185, 129, 0.6);
      background: rgba(16, 185, 129, 0.22);
      color: #a7f3d0;
    }

    .ob-load-more-wrap {
      display: flex;
      justify-content: center;
      padding: 8px 0 4px;
    }

    .ob-empty-state {
      text-align: center;
      padding: 32px 18px;
      border-radius: 16px;
      border: 1px dashed var(--border-subtle, rgba(148, 163, 184, 0.25));
      background: rgba(17, 22, 34, 0.6);
      color: var(--text-secondary, #a2b1c7);
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 10px;
    }

    .ob-spinner {
      width: 28px;
      height: 28px;
      border-radius: 50%;
      border: 3px solid rgba(230, 184, 76, 0.2);
      border-top-color: var(--gold-bright, #f7d774);
      animation: obSpin 0.8s linear infinite;
    }
    @keyframes obSpin {
      to { transform: rotate(360deg); }
    }

    /* Step 3 — Summary */
    .ob-summary-prefs {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 13px 15px;
      border-radius: 14px;
      background: var(--bg-surface, #111622);
      border: 1px solid var(--border-subtle, rgba(148, 163, 184, 0.16));
    }
    .ob-summary-pills {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
    }
    .ob-summary-pill {
      padding: 5px 11px;
      border-radius: 999px;
      font-size: 0.82rem;
      font-weight: 700;
      background: rgba(230, 184, 76, 0.13);
      border: 1px solid rgba(230, 184, 76, 0.34);
      color: var(--gold-bright, #f7d774);
    }
    .ob-link-btn {
      background: none;
      border: none;
      padding: 4px 8px;
      font-size: 0.82rem;
      font-weight: 600;
      color: var(--text-secondary, #a2b1c7);
      text-decoration: underline;
      text-underline-offset: 3px;
    }
    .ob-link-btn:hover {
      color: var(--gold-bright, #f7d774);
    }

    .ob-summary-folders {
      display: grid;
      grid-template-columns: 1fr;
      gap: 8px;
    }
    @media (min-width: 640px) {
      .ob-summary-folders {
        grid-template-columns: repeat(2, 1fr);
      }
    }
    .ob-summary-folder-item {
      padding: 11px 13px;
      border-radius: 13px;
      background: var(--bg-surface, #111622);
      border: 1px solid rgba(230, 184, 76, 0.28);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
    }
    .ob-summary-folder-left {
      display: flex;
      flex-direction: column;
      gap: 3px;
      min-width: 0;
    }
    .ob-summary-folder-name {
      font-size: 0.9rem;
      font-weight: 700;
      color: var(--text-primary, #f1f5f9);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .ob-summary-folder-sub {
      font-size: 0.76rem;
      color: var(--text-secondary, #a2b1c7);
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
    }

    .ob-superpower-box {
      padding: 14px 16px;
      border-radius: 15px;
      background: linear-gradient(135deg, rgba(230, 184, 76, 0.14), rgba(16, 185, 129, 0.1));
      border: 1px solid rgba(230, 184, 76, 0.36);
      display: flex;
      align-items: flex-start;
      gap: 12px;
      font-size: 0.9rem;
      line-height: 1.48;
      color: var(--text-primary, #f1f5f9);
    }
    .ob-superpower-icon {
      font-size: 1.35rem;
      line-height: 1.1;
      flex-shrink: 0;
    }

    /* Sticky Footer */
    .ob-footer {
      flex-shrink: 0;
      border-top: 1px solid var(--border-subtle, rgba(148, 163, 184, 0.16));
      background: rgba(13, 18, 29, 0.96);
      backdrop-filter: blur(16px);
      -webkit-backdrop-filter: blur(16px);
      padding: 12px 16px calc(12px + var(--safe-bottom, env(safe-area-inset-bottom, 0px)));
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    @media (min-width: 820px) {
      .ob-footer {
        padding: 14px 24px;
      }
    }

    .ob-selected-strip {
      display: flex;
      align-items: center;
      gap: 8px;
      min-height: 32px;
    }
    .ob-selected-count {
      flex-shrink: 0;
      font-size: 0.78rem;
      font-weight: 700;
      color: var(--gold-bright, #f7d774);
      white-space: nowrap;
    }
    .ob-chips-scroll {
      display: flex;
      align-items: center;
      gap: 6px;
      overflow-x: auto;
      scrollbar-width: none;
      -webkit-overflow-scrolling: touch;
      flex: 1;
      min-width: 0;
    }
    .ob-chips-scroll::-webkit-scrollbar {
      display: none;
    }
    .ob-sel-chip {
      flex-shrink: 0;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 4px 10px;
      border-radius: 999px;
      border: 1px solid rgba(16, 185, 129, 0.46);
      background: rgba(16, 185, 129, 0.14);
      color: #d1fae5;
      font-size: 0.75rem;
      font-weight: 700;
      max-width: 190px;
    }
    .ob-sel-chip-text {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .ob-sel-chip-x {
      opacity: 0.85;
      font-weight: 800;
      font-size: 0.85rem;
      line-height: 1;
    }
    .ob-sel-chip:hover {
      border-color: rgba(239, 68, 68, 0.55);
      background: rgba(239, 68, 68, 0.16);
      color: #fecaca;
    }

    .ob-footer-actions {
      display: flex;
      align-items: center;
      gap: 10px;
    }
    .ob-footer-actions-stack {
      flex-direction: column;
      align-items: stretch;
    }
    @media (min-width: 560px) {
      .ob-footer-actions-stack {
        flex-direction: row-reverse;
        align-items: center;
        justify-content: space-between;
      }
    }

    .ob-btn-gold {
      flex: 1;
      min-height: 48px;
      padding: 12px 20px;
      border-radius: 14px;
      border: 1px solid rgba(255, 244, 200, 0.42);
      background: linear-gradient(135deg, #f7d774 0%, #e6b84c 52%, #c69228 100%);
      color: #111622;
      font-size: 0.98rem;
      font-weight: 800;
      letter-spacing: 0.01em;
      box-shadow: 0 8px 24px rgba(230, 184, 76, 0.28);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      transition: transform 0.14s ease, filter 0.16s ease, box-shadow 0.16s ease;
    }
    .ob-btn-gold:hover {
      filter: brightness(1.06);
      box-shadow: 0 10px 28px rgba(230, 184, 76, 0.38);
    }
    .ob-btn-gold:active {
      transform: scale(0.985);
    }
    .ob-btn-gold:disabled {
      opacity: 0.6;
      cursor: not-allowed;
    }

    .ob-btn-ghost {
      min-height: 48px;
      padding: 10px 16px;
      border-radius: 14px;
      border: 1px solid var(--border-subtle, rgba(148, 163, 184, 0.22));
      background: rgba(255, 255, 255, 0.04);
      color: var(--text-secondary, #a2b1c7);
      font-size: 0.9rem;
      font-weight: 700;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      transition: background 0.15s ease, color 0.15s ease, border-color 0.15s ease;
    }
    .ob-btn-ghost:hover {
      background: rgba(255, 255, 255, 0.09);
      color: var(--text-primary, #f1f5f9);
      border-color: rgba(230, 184, 76, 0.35);
    }

    .ob-skip-btn {
      background: none;
      border: none;
      padding: 8px 12px;
      color: var(--text-secondary, #a2b1c7);
      font-size: 0.85rem;
      font-weight: 600;
      text-align: center;
      transition: color 0.15s ease;
    }
    .ob-skip-btn:hover {
      color: var(--gold-bright, #f7d774);
    }
  `;
  document.head.appendChild(style);
}

// --- Data & Matching Helpers ---

function ensureMountRoot() {
  if (mountRoot && mountRoot.isConnected) return mountRoot;
  let el = document.getElementById('onboarding-modal-root');
  if (!el) {
    el = document.createElement('div');
    el.id = 'onboarding-modal-root';
    document.body.appendChild(el);
  }
  mountRoot = el;
  return mountRoot;
}

function getPrefixAliases(rawCode) {
  const clean = String(rawCode || '').trim().toUpperCase();
  if (!clean) return [];
  const norm = normalizeSetCode(clean);
  const prefixes = new Set([clean]);
  if (norm?.prefix) prefixes.add(norm.prefix);
  if (norm?.mappedPrefix) prefixes.add(norm.mappedPrefix);
  for (const p of Array.from(prefixes)) {
    const extra = EXTRA_PREFIX_ALIASES[p];
    if (extra) extra.forEach((x) => prefixes.add(x));
  }
  return Array.from(prefixes);
}

function makeFolderFromSet(setObj, fallbackAddedAt = Date.now()) {
  const setName = String(setObj.setName || setObj.set_name || '').trim();
  return {
    setName,
    setCode: String(setObj.setCode || setObj.set_code || '').trim(),
    tcgDate: String(setObj.tcgDate || setObj.tcg_date || '').trim(),
    numOfCards: Number(setObj.numOfCards ?? setObj.num_of_cards ?? 0) || 0,
    setImage: String(setObj.setImage || setObj.set_image || '').trim(),
    addedAt: Number(setObj.addedAt) || fallbackAddedAt,
  };
}

function getOwnedCountForSet(setObj) {
  const nameKey = String(setObj.set_name || setObj.setName || '').trim().toLowerCase();
  if (nameKey && existingCountsByName.has(nameKey)) {
    return existingCountsByName.get(nameKey);
  }
  const code = String(setObj.set_code || setObj.setCode || '').trim().toUpperCase();
  if (code && existingCountsByPrefix.has(code)) {
    return existingCountsByPrefix.get(code);
  }
  return 0;
}

function rebuildUnmatchedPrefixCounts() {
  existingCountsByPrefix = new Map();
  if (!Array.isArray(allSets) || allSets.length === 0) return;
  const officialNames = new Set(allSets.map((s) => String(s.set_name || '').trim().toLowerCase()));
  for (const summary of store.getExistingCardSetSummaries()) {
    const key = String(summary.setName || '').trim().toLowerCase();
    // Only use prefix fallback if this card's setName does not match an official set_name directly
    if (key && officialNames.has(key)) continue;
    if (summary.setCode) {
      const aliases = getPrefixAliases(summary.setCode);
      for (const alias of aliases) {
        existingCountsByPrefix.set(alias, (existingCountsByPrefix.get(alias) || 0) + (Number(summary.count) || 0));
      }
    }
  }
}

function hydrateStateFromStore() {
  const profile = store.getProfile();
  const entries = store.getAllEntries();
  const summaries = store.getExistingCardSetSummaries();

  draftGoal = ['unique', 'master', 'playset'].includes(profile.collectionGoal)
    ? profile.collectionGoal
    : 'unique';
  draftLanguage = profile.defaultLanguage || 'IT';
  draftEdition = profile.defaultEdition || '1st';
  draftCondition = profile.defaultCondition || 'NM';

  const totalCopies = entries.reduce((sum, e) => sum + Math.max(0, Number(e.quantity) || 0), 0);
  existingStats = {
    totalCopies,
    uniqueEntries: entries.length,
    setsCount: summaries.length,
  };

  existingCountsByName = new Map();
  existingCountsByPrefix = new Map();

  for (const s of summaries) {
    const key = String(s.setName || '').trim().toLowerCase();
    if (key) {
      existingCountsByName.set(key, (existingCountsByName.get(key) || 0) + (Number(s.count) || 0));
    }
    if (s.setCode) {
      const aliases = getPrefixAliases(s.setCode);
      for (const alias of aliases) {
        existingCountsByPrefix.set(alias, (existingCountsByPrefix.get(alias) || 0) + (Number(s.count) || 0));
      }
    }
  }

  selectedFolders = new Map();

  // 1. Preserve all already-saved folders
  for (const folder of store.getFolders()) {
    const key = folder.setName.toLowerCase();
    if (!selectedFolders.has(key)) {
      selectedFolders.set(key, makeFolderFromSet(folder));
    }
  }

  // 2. Non-destructively pre-select all sets where Alfredo already owns cards
  for (const summary of summaries) {
    const key = String(summary.setName || '').trim().toLowerCase();
    if (!key || selectedFolders.has(key)) continue;
    selectedFolders.set(key, {
      setName: summary.setName,
      setCode: summary.setCode || '',
      tcgDate: '',
      numOfCards: 0,
      setImage: '',
      addedAt: Date.now(),
    });
  }

  if (allSets.length > 0) {
    reconcileSelectedWithOfficialSets();
  }
}

function reconcileSelectedWithOfficialSets() {
  if (!Array.isArray(allSets) || allSets.length === 0) return;

  const byName = new Map();
  const byCode = new Map();
  for (const s of allSets) {
    const nk = String(s.set_name || '').trim().toLowerCase();
    if (nk) byName.set(nk, s);
    const ck = String(s.set_code || '').trim().toUpperCase();
    if (ck) {
      if (!byCode.has(ck)) byCode.set(ck, []);
      byCode.get(ck).push(s);
    }
  }

  for (const [key, folder] of Array.from(selectedFolders.entries())) {
    let match = byName.get(key);
    if (!match && folder.setCode) {
      const aliases = getPrefixAliases(folder.setCode);
      for (const alias of aliases) {
        const candidates = byCode.get(alias);
        if (candidates && candidates.length === 1) {
          match = candidates[0];
          break;
        }
      }
    }
    if (match) {
      const enriched = makeFolderFromSet(match, folder.addedAt);
      const nextKey = enriched.setName.toLowerCase();
      if (nextKey !== key && existingCountsByName.has(key)) {
        const prevCount = existingCountsByName.get(key) || 0;
        existingCountsByName.set(nextKey, (existingCountsByName.get(nextKey) || 0) + prevCount);
      }
      selectedFolders.set(nextKey, enriched);
      if (nextKey !== key) {
        selectedFolders.delete(key);
      }
    }
  }
  rebuildUnmatchedPrefixCounts();
}

async function ensureSetsLoaded({ force = false } = {}) {
  if (allSets.length > 0 && !force) return allSets;
  if (setsFetchPromise && !force) return setsFetchPromise;

  setsLoading = true;
  setsError = '';
  if (isOpen && currentStep === 2) {
    updateStep2ListUI();
  }

  setsFetchPromise = api
    .getSets({ forceRefresh: force })
    .then((list) => {
      allSets = Array.isArray(list) ? list : [];
      let maxYr = 0;
      for (const s of allSets) {
        const y = parseInt(String(s.tcg_date || '').slice(0, 4), 10);
        if (Number.isFinite(y) && y > maxYr && y <= new Date().getFullYear() + 1) {
          maxYr = y;
        }
      }
      latestSetYear = maxYr > 2000 ? maxYr : new Date().getFullYear();
      reconcileSelectedWithOfficialSets();
      setsLoading = false;
      setsError = '';
      if (isOpen && currentStep === 2) {
        updateStep2ListUI();
        updateStep2FooterUI();
      } else if (isOpen && currentStep === 3) {
        renderModal();
      }
      return allSets;
    })
    .catch((err) => {
      setsLoading = false;
      setsError = err?.message || 'Impossibile caricare la lista dei set';
      setsFetchPromise = null;
      if (isOpen && currentStep === 2) {
        updateStep2ListUI();
      }
      return [];
    });

  return setsFetchPromise;
}

function getSetYear(setObj) {
  const y = parseInt(String(setObj?.tcg_date || '').slice(0, 4), 10);
  return Number.isFinite(y) ? y : 0;
}

function formatSetDate(tcgDate) {
  if (!tcgDate) return 'Data N/D';
  const match = String(tcgDate).match(/^(\d{4})-(\d{2})/);
  if (!match) return String(tcgDate);
  const months = ['Gen', 'Feb', 'Mar', 'Apr', 'Mag', 'Giu', 'Lug', 'Ago', 'Set', 'Ott', 'Nov', 'Dic'];
  const monthIdx = Math.max(0, Math.min(11, parseInt(match[2], 10) - 1));
  return `${months[monthIdx]} ${match[1]}`;
}

function isIconicSet(setObj) {
  const code = String(setObj.set_code || '').trim().toUpperCase();
  if (ICONIC_CODE_RANK.has(code)) return true;
  const nameLower = String(setObj.set_name || '').toLowerCase();
  return ICONIC_NAME_PATTERNS.some((p) => nameLower.includes(p));
}

function matchesCategory(setObj, catId) {
  const nameLower = String(setObj.set_name || '').toLowerCase();
  const codeUpper = String(setObj.set_code || '').trim().toUpperCase();
  const year = getSetYear(setObj);

  switch (catId) {
    case 'iconic':
      return isIconicSet(setObj) || getOwnedCountForSet(setObj) > 0;
    case 'vintage':
      return year > 0 && year <= 2006;
    case 'rarity':
      return (
        nameLower.includes('rarity') ||
        nameLower.includes('25th') ||
        nameLower.includes('quarter century') ||
        nameLower.includes('bonanza') ||
        nameLower.includes('stampede') ||
        /^RA0\d/.test(codeUpper)
      );
    case 'tin':
      return nameLower.includes('tin') || nameLower.includes('mega');
    case 'recent': {
      const cutoffYear = Math.max(2023, latestSetYear - 1);
      return year >= cutoffYear;
    }
    case 'all':
    default:
      return true;
  }
}

function getMergedCatalogSets() {
  const result = [...allSets];
  const seen = new Set(allSets.map((s) => String(s.set_name || '').trim().toLowerCase()));

  // Always include any existing/selected custom folders even if offline or absent from API
  for (const folder of selectedFolders.values()) {
    const key = folder.setName.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      result.unshift({
        set_name: folder.setName,
        set_code: folder.setCode,
        tcg_date: folder.tcgDate,
        num_of_cards: folder.numOfCards,
        set_image: folder.setImage,
      });
    }
  }
  return result;
}

function getFilteredSets() {
  const catalog = getMergedCatalogSets();
  const rawQuery = searchQuery.trim();

  if (rawQuery) {
    const qLower = rawQuery.toLowerCase();
    const qUpper = rawQuery.toUpperCase();
    const norm = normalizeSetCode(rawQuery);
    const aliases = new Set(getPrefixAliases(rawQuery));
    if (norm?.prefix) aliases.add(norm.prefix);
    if (norm?.mappedPrefix) {
      aliases.add(norm.mappedPrefix);
      getPrefixAliases(norm.mappedPrefix).forEach((a) => aliases.add(a));
    }

    const scored = [];
    for (const s of catalog) {
      const name = String(s.set_name || '');
      const nameLower = name.toLowerCase();
      const code = String(s.set_code || '').trim().toUpperCase();
      const codeLower = code.toLowerCase();

      let score = 0;
      if (code && aliases.has(code)) {
        score = 120;
      } else if (code && code === qUpper) {
        score = 115;
      } else if (code && Array.from(aliases).some((a) => a.length >= 3 && code.startsWith(a))) {
        score = 95;
      } else if (nameLower === qLower) {
        score = 110;
      } else if (nameLower.startsWith(qLower)) {
        score = 85;
      } else if (nameLower.includes(qLower)) {
        score = 70;
      } else if (codeLower && codeLower.includes(qLower)) {
        score = 65;
      } else {
        // Multi-word partial match (e.g. "blue eyes 25th")
        const tokens = qLower.split(/\s+/).filter(Boolean);
        if (tokens.length > 1 && tokens.every((t) => nameLower.includes(t) || codeLower.includes(t))) {
          score = 60;
        }
      }

      if (score > 0) {
        const ownedBoost = getOwnedCountForSet(s) > 0 ? 15 : 0;
        const selBoost = selectedFolders.has(nameLower) ? 8 : 0;
        scored.push({ set: s, score: score + ownedBoost + selBoost });
      }
    }

    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return String(b.set.tcg_date || '').localeCompare(String(a.set.tcg_date || ''));
    });

    return scored.map((x) => x.set);
  }

  // Category filter mode
  const filtered = catalog.filter((s) => matchesCategory(s, activeCategory));

  filtered.sort((a, b) => {
    const ownedA = getOwnedCountForSet(a);
    const ownedB = getOwnedCountForSet(b);
    if (ownedA !== ownedB) return ownedB - ownedA;

    const selA = selectedFolders.has(String(a.set_name || '').trim().toLowerCase()) ? 1 : 0;
    const selB = selectedFolders.has(String(b.set_name || '').trim().toLowerCase()) ? 1 : 0;
    if (selA !== selB) return selB - selA;

    if (activeCategory === 'iconic') {
      const rankA = ICONIC_CODE_RANK.has(String(a.set_code || '').toUpperCase())
        ? ICONIC_CODE_RANK.get(String(a.set_code || '').toUpperCase())
        : 999;
      const rankB = ICONIC_CODE_RANK.has(String(b.set_code || '').toUpperCase())
        ? ICONIC_CODE_RANK.get(String(b.set_code || '').toUpperCase())
        : 999;
      if (rankA !== rankB) return rankA - rankB;
    }

    if (activeCategory === 'vintage') {
      const da = String(a.tcg_date || '9999');
      const db = String(b.tcg_date || '9999');
      if (da !== db) return da.localeCompare(db);
    }

    const da = String(a.tcg_date || '');
    const db = String(b.tcg_date || '');
    if (da !== db) return db.localeCompare(da);
    return String(a.set_name || '').localeCompare(String(b.set_name || ''));
  });

  return filtered;
}

function getOrderedSelectedFolders() {
  return Array.from(selectedFolders.values()).sort((a, b) => {
    const ownedA = getOwnedCountForSet(a);
    const ownedB = getOwnedCountForSet(b);
    if (ownedA !== ownedB) return ownedB - ownedA;
    return a.setName.localeCompare(b.setName, 'it');
  });
}

function toggleFolderSelection(setName) {
  const key = String(setName || '').trim().toLowerCase();
  if (!key) return;

  if (selectedFolders.has(key)) {
    selectedFolders.delete(key);
  } else {
    const match = allSets.find((s) => String(s.set_name || '').trim().toLowerCase() === key);
    if (match) {
      selectedFolders.set(key, makeFolderFromSet(match));
    } else {
      selectedFolders.set(key, {
        setName: String(setName).trim(),
        setCode: '',
        tcgDate: '',
        numOfCards: 0,
        setImage: '',
        addedAt: Date.now(),
      });
    }
  }
}

// --- Save & Navigation Actions ---

async function finalizeOnboarding({ skipped = false } = {}) {
  if (isSaving) return;
  isSaving = true;
  updateSaveButtonsBusy(true);

  try {
    const folders = getOrderedSelectedFolders();

    if (currentMode === 'add-folders') {
      await store.updatePreferences({
        onboardingDone: true,
        folders,
      });
      closeOnboardingModal();
      showToast(
        folders.length === 1
          ? '1 Cartella Set salvata nel tuo Vault!'
          : `${folders.length} Cartelle Set salvate nel tuo Vault!`,
        'success'
      );
      return;
    }

    await store.completeOnboarding({
      ownerName: 'Alfredo',
      collectionGoal: draftGoal,
      defaultLanguage: draftLanguage,
      defaultEdition: draftEdition,
      defaultCondition: draftCondition || 'NM',
      folders,
    });

    closeOnboardingModal();

    if (skipped) {
      showToast(
        folders.length > 0
          ? `Bentornato Alfredo! ${folders.length} cartelle già pronte per te.`
          : 'Vault aperto! Potrai creare le tue Cartelle Set in qualsiasi momento.',
        'info'
      );
    } else {
      showToast(
        folders.length > 0
          ? `Vault pronto Alfredo! ${folders.length} ${folders.length === 1 ? 'Cartella Set attiva' : 'Cartelle Set attive'}.`
          : 'Preferenze salvate! Ora puoi aggiungere le tue Cartelle Set.',
        'success'
      );
    }

    navigateTo('expansions');
  } catch (err) {
    console.error('[Onboarding] Failed to save profile:', err);
    showToast('Errore nel salvataggio preferenze. Riprova.', 'error', 3400);
  } finally {
    isSaving = false;
    updateSaveButtonsBusy(false);
  }
}

function updateSaveButtonsBusy(busy) {
  if (!mountRoot) return;
  mountRoot.querySelectorAll('[data-ob-action="finish"], [data-ob-action="skip"], [data-ob-action="save-folders"]').forEach((btn) => {
    btn.disabled = busy;
  });
}

// --- Rendering Helpers ---

function renderTopBar() {
  if (currentMode === 'add-folders') {
    return `
      <header class="ob-topbar">
        <div class="ob-topbar-title">
          <span aria-hidden="true">📁</span>
          <span>Cartelle Set di Alfredo</span>
        </div>
        <button type="button" class="ob-close-btn" data-ob-action="close" aria-label="Chiudi">✕</button>
      </header>
    `;
  }

  const steps = [
    { num: 1, label: 'Preferenze' },
    { num: 2, label: 'I Tuoi Set' },
    { num: 3, label: 'Pronti!' },
  ];

  const pillsHtml = steps
    .map((st, idx) => {
      const isActive = currentStep === st.num;
      const isDone = currentStep > st.num;
      const cls = `ob-step-pill${isActive ? ' is-active' : ''}${isDone ? ' is-done' : ''}`;
      const clickable = isDone || isActive;
      return `
        ${idx > 0 ? '<span class="ob-step-sep" aria-hidden="true"></span>' : ''}
        <button
          type="button"
          class="${cls}"
          data-ob-goto="${st.num}"
          ${clickable ? '' : 'disabled'}
          aria-current="${isActive ? 'step' : 'false'}"
        >
          <span class="ob-step-num">${isDone ? '✓' : st.num}</span>
          <span class="ob-step-label">${escapeHtml(st.label)}</span>
        </button>
      `;
    })
    .join('');

  return `
    <header class="ob-topbar">
      <nav class="ob-stepper" aria-label="Avanzamento configurazione">${pillsHtml}</nav>
      <button type="button" class="ob-close-btn" data-ob-action="close" aria-label="Chiudi">✕</button>
    </header>
  `;
}

function renderStep1() {
  const { totalCopies, setsCount } = existingStats;
  const hasExisting = totalCopies > 0 || existingStats.uniqueEntries > 0;
  const cardsCount = totalCopies || existingStats.uniqueEntries;
  const cardsWord = cardsCount === 1 ? 'carta' : 'carte';
  const setsWord = setsCount === 1 ? 'espansione' : 'espansioni';

  const shieldHtml = hasExisting
    ? `
      <div class="ob-shield-banner" role="status">
        <span class="ob-shield-icon" aria-hidden="true">🛡️</span>
        <div>
          Abbiamo già trovato <strong>${escapeHtml(cardsCount.toLocaleString('it-IT'))} ${cardsWord}</strong> nella tua collezione${
            setsCount > 0 ? ` in <strong>${escapeHtml(String(setsCount))} ${setsWord}</strong>` : ''
          }: restano tutte al sicuro e le abbiamo già selezionate come tue Cartelle!
        </div>
      </div>
    `
    : '';

  const goalCardsHtml = GOAL_OPTIONS.map((opt) => {
    const selected = draftGoal === opt.id;
    return `
      <button
        type="button"
        class="ob-goal-card${selected ? ' is-selected' : ''}"
        data-ob-goal="${escapeHtml(opt.id)}"
        aria-pressed="${selected ? 'true' : 'false'}"
      >
        <div class="ob-goal-head">
          <span class="ob-goal-title-wrap">
            <span class="ob-goal-icon" aria-hidden="true">${opt.icon}</span>
            <span>${escapeHtml(opt.title)}</span>
          </span>
          ${opt.badge ? `<span class="ob-goal-rec">${escapeHtml(opt.badge)}</span>` : ''}
        </div>
        <div class="ob-goal-desc">${escapeHtml(opt.desc)}</div>
        <span class="ob-goal-check" aria-hidden="true">✓</span>
      </button>
    `;
  }).join('');

  const langPillsHtml = LANGUAGE_OPTIONS.map((lang) => {
    const selected = draftLanguage === lang.code;
    return `
      <button
        type="button"
        class="ob-pill-btn${selected ? ' is-selected' : ''}"
        data-ob-lang="${escapeHtml(lang.code)}"
        aria-pressed="${selected ? 'true' : 'false'}"
      >
        <span aria-hidden="true">${lang.flag}</span>
        <span>${escapeHtml(lang.label)}</span>
      </button>
    `;
  }).join('');

  const editionPillsHtml = EDITION_OPTIONS.map((ed) => {
    const selected = draftEdition === ed.code;
    return `
      <button
        type="button"
        class="ob-pill-btn${selected ? ' is-selected' : ''}"
        data-ob-edition="${escapeHtml(ed.code)}"
        aria-pressed="${selected ? 'true' : 'false'}"
      >
        <span>${escapeHtml(ed.label)}</span>
      </button>
    `;
  }).join('');

  return `
    <div class="ob-body">
      <div class="ob-hero">
        <span class="ob-badge-gold">✨ Dedicato ad Alfredo</span>
        <h2 class="ob-title" id="ob-dialog-title">Ciao Alfredo! Costruiamo il tuo Vault Yu-Gi-Oh!</h2>
        <p class="ob-subtitle">
          Due domande veloci per impostare il tuo stile di collezione e creare subito le cartelle dei set che vuoi completare.
        </p>
      </div>

      ${shieldHtml}

      <div class="ob-section">
        <h3 class="ob-section-label">
          <span class="ob-section-num">1</span>
          <span>Come collezioni i tuoi set?</span>
        </h3>
        <div class="ob-goal-grid">${goalCardsHtml}</div>
      </div>

      <div class="ob-section">
        <h3 class="ob-section-label">
          <span class="ob-section-num">2</span>
          <span>Quando segni una carta al volo, che lingua ed edizione usiamo di default?</span>
        </h3>
        <div class="ob-prefs-grid">
          <div class="ob-pref-box">
            <span class="ob-pref-title">Lingua predefinita</span>
            <div class="ob-pills-row">${langPillsHtml}</div>
          </div>
          <div class="ob-pref-box">
            <span class="ob-pref-title">Edizione predefinita</span>
            <div class="ob-pills-row">${editionPillsHtml}</div>
          </div>
        </div>
      </div>
    </div>

    <footer class="ob-footer">
      <div class="ob-footer-actions ob-footer-actions-stack">
        <button type="button" class="ob-btn-gold" data-ob-action="next-to-step2">
          <span>Scegli i tuoi Set →</span>
        </button>
        <button type="button" class="ob-skip-btn" data-ob-action="skip">
          Salta per ora
        </button>
      </div>
    </footer>
  `;
}

function renderSetCardHtml(setObj) {
  const name = String(setObj.set_name || '').trim();
  const code = String(setObj.set_code || '').trim();
  const dateLabel = formatSetDate(setObj.tcg_date);
  const numCards = Number(setObj.num_of_cards || 0);
  const key = name.toLowerCase();
  const isSelected = selectedFolders.has(key);
  const ownedCount = getOwnedCountForSet(setObj);

  const ownedBadge = ownedCount > 0
    ? `<span class="ob-owned-badge">✓ Hai già ${escapeHtml(String(ownedCount))} ${ownedCount === 1 ? 'carta' : 'carte'}</span>`
    : '';

  return `
    <button
      type="button"
      class="ob-set-card${isSelected ? ' is-selected' : ''}"
      data-ob-toggle-set="${escapeHtml(name)}"
      role="checkbox"
      aria-checked="${isSelected ? 'true' : 'false'}"
    >
      <div class="ob-set-top">
        <div class="ob-set-code-group">
          ${code ? `<span class="ob-code-badge">${escapeHtml(code)}</span>` : ''}
          ${ownedBadge}
        </div>
      </div>
      <div class="ob-set-name">${escapeHtml(name)}</div>
      <div class="ob-set-bottom">
        <div class="ob-set-meta">
          <span>${escapeHtml(dateLabel)}</span>
          ${numCards > 0 ? `<span>·</span><span>${escapeHtml(String(numCards))} carte</span>` : ''}
        </div>
        <span class="ob-folder-pill">${isSelected ? '📁 Cartella aggiunta ✓' : '+ Aggiungi Cartella'}</span>
      </div>
    </button>
  `;
}

function renderStep2ListContent() {
  if (setsLoading && allSets.length === 0) {
    return `
      <div class="ob-empty-state">
        <div class="ob-spinner" aria-hidden="true"></div>
        <div>Caricamento di tutte le espansioni Yu-Gi-Oh!...</div>
      </div>
    `;
  }

  if (setsError && allSets.length === 0) {
    return `
      <div class="ob-empty-state">
        <div>⚠️ ${escapeHtml(setsError)}</div>
        <button type="button" class="ob-btn-ghost" data-ob-action="retry-sets">Riprova</button>
      </div>
    `;
  }

  const filtered = getFilteredSets();
  if (filtered.length === 0) {
    return `
      <div class="ob-empty-state">
        <div>Nessun set trovato per <strong>"${escapeHtml(searchQuery.trim())}"</strong>.</div>
        <button type="button" class="ob-btn-ghost" data-ob-action="clear-search">Mostra tutti i set</button>
      </div>
    `;
  }

  const slice = filtered.slice(0, visibleLimit);
  const remaining = filtered.length - slice.length;

  return `
    <div class="ob-set-list">
      ${slice.map(renderSetCardHtml).join('')}
    </div>
    ${
      remaining > 0
        ? `
      <div class="ob-load-more-wrap">
        <button type="button" class="ob-btn-ghost" data-ob-action="load-more">
          Mostra altri set (${escapeHtml(String(remaining))} rimanenti)
        </button>
      </div>
    `
        : ''
    }
  `;
}

function renderStep2SelectedChipsHtml() {
  const ordered = getOrderedSelectedFolders();
  if (ordered.length === 0) {
    return `<span style="font-size:0.78rem;color:var(--text-secondary,#a2b1c7);">Tocca un set qui sopra per creare la tua prima Cartella</span>`;
  }
  return ordered
    .map((f) => {
      const shortLabel = f.setCode ? `${f.setCode} · ${f.setName}` : f.setName;
      return `
        <button
          type="button"
          class="ob-sel-chip"
          data-ob-remove-chip="${escapeHtml(f.setName)}"
          title="Rimuovi cartella ${escapeHtml(f.setName)}"
        >
          <span class="ob-sel-chip-text">${escapeHtml(shortLabel)}</span>
          <span class="ob-sel-chip-x" aria-hidden="true">×</span>
        </button>
      `;
    })
    .join('');
}

function renderStep2() {
  const isAddOnly = currentMode === 'add-folders';
  const count = selectedFolders.size;

  const catsHtml = CATEGORY_CHIPS.map((cat) => {
    const active = !searchQuery.trim() && activeCategory === cat.id;
    return `
      <button
        type="button"
        class="ob-cat-chip${active ? ' is-active' : ''}"
        data-ob-cat="${escapeHtml(cat.id)}"
        aria-pressed="${active ? 'true' : 'false'}"
      >${escapeHtml(cat.label)}</button>
    `;
  }).join('');

  const filteredCount = getFilteredSets().length;
  const metaText = setsLoading && allSets.length === 0
    ? 'Caricamento catalogo espansioni...'
    : (searchQuery.trim()
      ? `${filteredCount} ${filteredCount === 1 ? 'set trovato' : 'set trovati'} in tutto il catalogo`
      : `${filteredCount} espansioni in questa categoria · ${allSets.length || filteredCount} totali`);

  const primaryCtaText = isAddOnly
    ? `Salva Cartelle (${count}) ✓`
    : `Avanti · Riepilogo (${count}) →`;

  const primaryAction = isAddOnly ? 'save-folders' : 'next-to-step3';

  return `
    <div class="ob-body ob-body-step2">
      <div class="ob-hero">
        <h2 class="ob-title" id="ob-dialog-title">
          ${isAddOnly ? 'Quali SET vuoi aggiungere alle tue Cartelle?' : 'Quali SET ti piacciono? Creiamo una Cartella per ognuno'}
        </h2>
        <p class="ob-subtitle">
          Cerca per nome o codice (anche italiano come <strong>LDD</strong> o <strong>PMT</strong>) oppure scegli dalle categorie rapide.
        </p>
      </div>

      <div class="ob-search-wrap">
        <svg class="ob-search-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <circle cx="11" cy="11" r="7"></circle>
          <path d="M20 20l-3.8-3.8"></path>
        </svg>
        <input
          type="search"
          id="ob-set-search"
          class="ob-search-input"
          value="${escapeHtml(searchQuery)}"
          placeholder="Cerca un set per nome o codice, es. LOB, LDD, RA01, Rarity, Tin..."
          autocomplete="off"
          autocorrect="off"
          spellcheck="false"
        />
        <button
          type="button"
          id="ob-search-clear"
          class="ob-search-clear"
          data-ob-action="clear-search"
          aria-label="Cancella ricerca"
          ${searchQuery ? '' : 'hidden'}
        >✕</button>
      </div>

      <div class="ob-cats-scroll" id="ob-category-chips" role="tablist" aria-label="Categorie set">
        ${catsHtml}
      </div>

      <div class="ob-results-meta" id="ob-results-meta">
        <span>${escapeHtml(metaText)}</span>
        ${existingStats.setsCount > 0 ? '<span class="ob-results-hint">🛡️ Set già iniziati pre-selezionati</span>' : ''}
      </div>

      <div id="ob-set-list-host">
        ${renderStep2ListContent()}
      </div>
    </div>

    <footer class="ob-footer">
      <div class="ob-selected-strip">
        <span class="ob-selected-count" id="ob-selected-count">📁 ${escapeHtml(String(count))} ${count === 1 ? 'cartella scelta' : 'cartelle scelte'}</span>
        <div class="ob-chips-scroll" id="ob-selected-chips">
          ${renderStep2SelectedChipsHtml()}
        </div>
      </div>

      <div class="ob-footer-actions">
        ${
          isAddOnly
            ? `<button type="button" class="ob-btn-ghost" data-ob-action="close">Annulla</button>`
            : `<button type="button" class="ob-btn-ghost" data-ob-action="back-to-step1">← Indietro</button>`
        }
        <button type="button" class="ob-btn-gold" id="ob-step2-primary" data-ob-action="${primaryAction}">
          <span>${escapeHtml(primaryCtaText)}</span>
        </button>
      </div>
    </footer>
  `;
}

function renderStep3() {
  const goalObj = GOAL_OPTIONS.find((g) => g.id === draftGoal) || GOAL_OPTIONS[0];
  const langObj = LANGUAGE_OPTIONS.find((l) => l.code === draftLanguage) || { flag: '🌐', label: draftLanguage };
  const edObj = EDITION_OPTIONS.find((e) => e.code === draftEdition) || { label: draftEdition };
  const folders = getOrderedSelectedFolders();

  const foldersHtml =
    folders.length > 0
      ? `
        <div class="ob-summary-folders">
          ${folders
            .map((f) => {
              const owned = getOwnedCountForSet(f);
              return `
                <div class="ob-summary-folder-item">
                  <div class="ob-summary-folder-left">
                    <div class="ob-summary-folder-name">📁 ${escapeHtml(f.setName)}</div>
                    <div class="ob-summary-folder-sub">
                      ${f.setCode ? `<span class="ob-code-badge">${escapeHtml(f.setCode)}</span>` : ''}
                      ${f.numOfCards > 0 ? `<span>${escapeHtml(String(f.numOfCards))} carte</span>` : ''}
                      ${f.tcgDate ? `<span>· ${escapeHtml(formatSetDate(f.tcgDate))}</span>` : ''}
                    </div>
                  </div>
                  ${
                    owned > 0
                      ? `<span class="ob-owned-badge">✓ ${escapeHtml(String(owned))} nel Vault</span>`
                      : ''
                  }
                </div>
              `;
            })
            .join('')}
        </div>
      `
      : `
        <div class="ob-empty-state">
          <div>Non hai ancora scelto nessuna Cartella Set: nessun problema, potrai aggiungerne quante vuoi in 1 tocco dal tasto <strong>＋ Nuova Cartella Set</strong>!</div>
        </div>
      `;

  return `
    <div class="ob-body">
      <div class="ob-hero">
        <span class="ob-badge-gold">✨ Tutto Pronto per Alfredo</span>
        <h2 class="ob-title" id="ob-dialog-title">Le Tue Cartelle Sono Pronte!</h2>
        <p class="ob-subtitle">
          Ecco il riepilogo del tuo Vault personalizzato. Potrai aggiungere nuovi set o cambiare preferenze in qualsiasi momento.
        </p>
      </div>

      <div class="ob-summary-prefs">
        <div class="ob-summary-pills">
          <span class="ob-summary-pill">${goalObj.icon} ${escapeHtml(goalObj.title)}</span>
          <span class="ob-summary-pill">${langObj.flag} ${escapeHtml(langObj.label)}</span>
          <span class="ob-summary-pill">🏷️ ${escapeHtml(edObj.label)}</span>
        </div>
        <button type="button" class="ob-link-btn" data-ob-action="back-to-step1">Modifica</button>
      </div>

      <div class="ob-superpower-box">
        <span class="ob-superpower-icon" aria-hidden="true">⚡</span>
        <div>
          Dentro ogni cartella potrai segnare le carte con 1 tocco e dalla barra in cima saprai in 2 secondi se una carta ti manca o se è già in una delle tue cartelle!
        </div>
      </div>

      <div class="ob-section">
        <h3 class="ob-section-label">
          <span class="ob-section-num">${escapeHtml(String(folders.length))}</span>
          <span>${folders.length === 1 ? 'La tua Cartella Set' : 'Le tue Cartelle Set'}</span>
        </h3>
        ${foldersHtml}
      </div>
    </div>

    <footer class="ob-footer">
      <div class="ob-footer-actions">
        <button type="button" class="ob-btn-ghost" data-ob-action="back-to-step2">← Modifica Set</button>
        <button type="button" class="ob-btn-gold" data-ob-action="finish">
          <span>🚀 Apri le Mie Cartelle</span>
        </button>
      </div>
    </footer>
  `;
}

// --- Surgical DOM Updates for Step 2 (preserves iOS keyboard & input focus) ---

function updateStep2ListUI() {
  if (!mountRoot) return;
  const listHost = mountRoot.querySelector('#ob-set-list-host');
  if (listHost) {
    listHost.innerHTML = renderStep2ListContent();
  }
  const metaEl = mountRoot.querySelector('#ob-results-meta');
  if (metaEl) {
    const filteredCount = getFilteredSets().length;
    const metaText = setsLoading && allSets.length === 0
      ? 'Caricamento catalogo espansioni...'
      : (searchQuery.trim()
        ? `${filteredCount} ${filteredCount === 1 ? 'set trovato' : 'set trovati'} in tutto il catalogo`
        : `${filteredCount} espansioni in questa categoria · ${allSets.length || filteredCount} totali`);
    metaEl.innerHTML = `
      <span>${escapeHtml(metaText)}</span>
      ${existingStats.setsCount > 0 ? '<span class="ob-results-hint">🛡️ Set già iniziati pre-selezionati</span>' : ''}
    `;
  }
  const clearBtn = mountRoot.querySelector('#ob-search-clear');
  if (clearBtn) {
    clearBtn.hidden = !searchQuery;
  }
  const catsHost = mountRoot.querySelector('#ob-category-chips');
  if (catsHost) {
    catsHost.querySelectorAll('[data-ob-cat]').forEach((btn) => {
      const active = !searchQuery.trim() && btn.dataset.obCat === activeCategory;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
  }
}

function updateStep2FooterUI() {
  if (!mountRoot) return;
  const count = selectedFolders.size;
  const countEl = mountRoot.querySelector('#ob-selected-count');
  if (countEl) {
    countEl.textContent = `📁 ${count} ${count === 1 ? 'cartella scelta' : 'cartelle scelte'}`;
  }
  const chipsEl = mountRoot.querySelector('#ob-selected-chips');
  if (chipsEl) {
    chipsEl.innerHTML = renderStep2SelectedChipsHtml();
  }
  const primaryBtn = mountRoot.querySelector('#ob-step2-primary');
  if (primaryBtn) {
    primaryBtn.innerHTML = `<span>${escapeHtml(
      currentMode === 'add-folders'
        ? `Salva Cartelle (${count}) ✓`
        : `Avanti · Riepilogo (${count}) →`
    )}</span>`;
  }
}

function renderModal() {
  const root = ensureMountRoot();
  if (!isOpen) {
    root.innerHTML = '';
    return;
  }

  let bodyAndFooter = '';
  if (currentStep === 1) {
    bodyAndFooter = renderStep1();
  } else if (currentStep === 2) {
    bodyAndFooter = renderStep2();
  } else {
    bodyAndFooter = renderStep3();
  }

  root.innerHTML = `
    <div class="ob-backdrop is-open" id="ob-backdrop" role="dialog" aria-modal="true" aria-labelledby="ob-dialog-title">
      <div class="ob-dialog" id="ob-dialog">
        ${renderTopBar()}
        ${bodyAndFooter}
      </div>
    </div>
  `;

  bindModalEvents();
}

function bindModalEvents() {
  if (!mountRoot) return;
  const backdrop = mountRoot.querySelector('#ob-backdrop');
  if (!backdrop) return;

  // Click delegation inside the modal
  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) {
      // Allow backdrop tap to dismiss in add-folders mode or once onboarding is done
      if (currentMode === 'add-folders' || store.isOnboardingDone()) {
        closeOnboardingModal();
      }
      return;
    }

    const goalBtn = e.target.closest('[data-ob-goal]');
    if (goalBtn) {
      draftGoal = goalBtn.dataset.obGoal;
      backdrop.querySelectorAll('[data-ob-goal]').forEach((b) => {
        const active = b.dataset.obGoal === draftGoal;
        b.classList.toggle('is-selected', active);
        b.setAttribute('aria-pressed', active ? 'true' : 'false');
      });
      return;
    }

    const langBtn = e.target.closest('[data-ob-lang]');
    if (langBtn) {
      draftLanguage = langBtn.dataset.obLang;
      backdrop.querySelectorAll('[data-ob-lang]').forEach((b) => {
        const active = b.dataset.obLang === draftLanguage;
        b.classList.toggle('is-selected', active);
        b.setAttribute('aria-pressed', active ? 'true' : 'false');
      });
      return;
    }

    const edBtn = e.target.closest('[data-ob-edition]');
    if (edBtn) {
      draftEdition = edBtn.dataset.obEdition;
      backdrop.querySelectorAll('[data-ob-edition]').forEach((b) => {
        const active = b.dataset.obEdition === draftEdition;
        b.classList.toggle('is-selected', active);
        b.setAttribute('aria-pressed', active ? 'true' : 'false');
      });
      return;
    }

    const catBtn = e.target.closest('[data-ob-cat]');
    if (catBtn) {
      activeCategory = catBtn.dataset.obCat || 'iconic';
      if (searchQuery) {
        searchQuery = '';
        const input = backdrop.querySelector('#ob-set-search');
        if (input) input.value = '';
      }
      visibleLimit = PAGE_CHUNK_SIZE;
      updateStep2ListUI();
      return;
    }

    const toggleSetBtn = e.target.closest('[data-ob-toggle-set]');
    if (toggleSetBtn) {
      const setName = toggleSetBtn.dataset.obToggleSet;
      toggleFolderSelection(setName);
      const isNowSelected = selectedFolders.has(String(setName || '').trim().toLowerCase());
      toggleSetBtn.classList.toggle('is-selected', isNowSelected);
      toggleSetBtn.setAttribute('aria-checked', isNowSelected ? 'true' : 'false');
      const pill = toggleSetBtn.querySelector('.ob-folder-pill');
      if (pill) {
        pill.textContent = isNowSelected ? '📁 Cartella aggiunta ✓' : '+ Aggiungi Cartella';
      }
      updateStep2FooterUI();
      return;
    }

    const removeChipBtn = e.target.closest('[data-ob-remove-chip]');
    if (removeChipBtn) {
      const setName = removeChipBtn.dataset.obRemoveChip;
      const key = String(setName || '').trim().toLowerCase();
      selectedFolders.delete(key);
      // Sync visible card button if currently rendered
      backdrop.querySelectorAll('[data-ob-toggle-set]').forEach((cardBtn) => {
        if (String(cardBtn.dataset.obToggleSet || '').trim().toLowerCase() === key) {
          cardBtn.classList.remove('is-selected');
          cardBtn.setAttribute('aria-checked', 'false');
          const pill = cardBtn.querySelector('.ob-folder-pill');
          if (pill) pill.textContent = '+ Aggiungi Cartella';
        }
      });
      updateStep2FooterUI();
      return;
    }

    const gotoBtn = e.target.closest('[data-ob-goto]');
    if (gotoBtn && !gotoBtn.disabled) {
      const stepNum = Number(gotoBtn.dataset.obGoto);
      if (stepNum >= 1 && stepNum <= 3 && stepNum !== currentStep) {
        currentStep = stepNum;
        if (currentStep === 2) ensureSetsLoaded();
        renderModal();
      }
      return;
    }

    const actionBtn = e.target.closest('[data-ob-action]');
    if (!actionBtn) return;
    const action = actionBtn.dataset.obAction;

    switch (action) {
      case 'close':
        closeOnboardingModal();
        break;
      case 'skip':
        finalizeOnboarding({ skipped: true });
        break;
      case 'next-to-step2':
        currentStep = 2;
        visibleLimit = PAGE_CHUNK_SIZE;
        ensureSetsLoaded();
        renderModal();
        break;
      case 'back-to-step1':
        currentStep = 1;
        renderModal();
        break;
      case 'next-to-step3':
        currentStep = 3;
        renderModal();
        break;
      case 'back-to-step2':
        currentStep = 2;
        ensureSetsLoaded();
        renderModal();
        break;
      case 'save-folders':
      case 'finish':
        finalizeOnboarding({ skipped: false });
        break;
      case 'clear-search': {
        searchQuery = '';
        visibleLimit = PAGE_CHUNK_SIZE;
        const input = backdrop.querySelector('#ob-set-search');
        if (input) {
          input.value = '';
          input.focus();
        }
        updateStep2ListUI();
        break;
      }
      case 'load-more':
        visibleLimit += PAGE_CHUNK_SIZE;
        updateStep2ListUI();
        break;
      case 'retry-sets':
        ensureSetsLoaded({ force: true });
        break;
      default:
        break;
    }
  });

  // Live search input listener (Step 2)
  const searchInput = backdrop.querySelector('#ob-set-search');
  if (searchInput) {
    searchInput.addEventListener('input', (e) => {
      searchQuery = e.target.value || '';
      visibleLimit = PAGE_CHUNK_SIZE;
      updateStep2ListUI();
    });
  }
}

function handleGlobalKeydown(e) {
  if (!isOpen) return;
  if (e.key === 'Escape') {
    e.preventDefault();
    closeOnboardingModal();
  }
}

function closeOnboardingModal() {
  if (!isOpen) return;
  isOpen = false;
  if (typeof document !== 'undefined' && document.body) {
    document.body.style.overflow = previousBodyOverflow;
  }
  if (mountRoot) {
    mountRoot.innerHTML = '';
  }
}

// --- Public API ---

export function initOnboardingModal(rootEl) {
  injectStylesOnce();
  if (rootEl) {
    mountRoot = rootEl;
  } else {
    ensureMountRoot();
  }

  if (busUnsub) {
    busUnsub();
    busUnsub = null;
  }

  busUnsub = vaultBus.on(VAULT_EVENTS.START_ONBOARDING, (detail = {}) => {
    const mode = detail?.mode === 'add-folders' ? 'add-folders' : 'interview';
    const defaultStart = mode === 'add-folders' ? 2 : 1;
    const startStep = Number(detail?.startStep) || defaultStart;
    openOnboardingModal({ mode, startStep });
  });

  if (!keydownBound && typeof window !== 'undefined') {
    window.addEventListener('keydown', handleGlobalKeydown);
    keydownBound = true;
  }
}

export function openOnboardingModal({ mode = 'interview', startStep = 1 } = {}) {
  injectStylesOnce();
  ensureMountRoot();

  currentMode = mode === 'add-folders' ? 'add-folders' : 'interview';
  currentStep = currentMode === 'add-folders'
    ? 2
    : Math.min(3, Math.max(1, Number(startStep) || 1));

  searchQuery = '';
  activeCategory = 'iconic';
  visibleLimit = PAGE_CHUNK_SIZE;
  isSaving = false;

  // Snapshot existing profile + cards non-destructively every time the modal opens
  hydrateStateFromStore();

  // Prefetch the full Yu-Gi-Oh! set catalog immediately so Step 2 feels instant
  ensureSetsLoaded();

  if (!isOpen && typeof document !== 'undefined' && document.body) {
    previousBodyOverflow = document.body.style.overflow || '';
    document.body.style.overflow = 'hidden';
  }
  isOpen = true;

  renderModal();
}
