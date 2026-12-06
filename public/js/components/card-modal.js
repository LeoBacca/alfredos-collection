/**
 * Alfredo's Collection — Card Detail Bottom-Sheet / Desktop Split Modal
 * High-res holographic card preview, full stats & effect, clickable archetype,
 * printings & rarity manager with +/- steppers, expansion jump, and owned variants editor.
 */

import { api } from '../api.js';
import { store } from '../store.js';
import {
  VAULT_EVENTS,
  vaultBus,
  showToast,
  navigateTo,
  matchSetCodes,
  getRarityInfo,
  CONDITIONS,
  EDITIONS,
  LANGUAGES,
  ATTRIBUTES_IT,
  RACES_MONSTER_IT,
  SPELL_TRAP_RACES_IT,
  getCardPriceEur,
  formatEur,
  getCardImageUrl,
  getDirectCardImageUrl,
  escapeHtml,
} from '../contracts.js';

const RACE_LABEL_MAP = new Map([
  ...RACES_MONSTER_IT.map((r) => [r.value.toLowerCase(), r.label]),
  ...SPELL_TRAP_RACES_IT.map((r) => [r.value.toLowerCase(), r.label]),
]);

const LANG_MAP = new Map(LANGUAGES.map((l) => [l.code, l]));
const EDITION_MAP = new Map(EDITIONS.map((e) => [e.code, e]));
const CONDITION_MAP = new Map(CONDITIONS.map((c) => [c.code, c]));

let rootEl = null;
let isOpen = false;
let activeCard = null;
let preferredContext = {
  setName: null,
  setCode: null,
  rarity: null,
};

let copyOpts = {
  language: 'IT',
  edition: '1st',
  condition: 'NM',
};

let printFilterQuery = '';
let editingVariantIdx = null;
let renderedVariants = [];
let renderedFolderStatuses = [];
let artZoomed = false;
let enrichSeq = 0;
let busUnsubs = [];
let keydownBound = false;

function injectStylesOnce() {
  if (document.getElementById('vault-card-modal-styles')) return;
  const style = document.createElement('style');
  style.id = 'vault-card-modal-styles';
  style.textContent = `
    .cm-backdrop {
      position: fixed;
      inset: 0;
      z-index: 1000;
      background: rgba(5, 7, 12, 0.78);
      backdrop-filter: blur(8px);
      -webkit-backdrop-filter: blur(8px);
      display: flex;
      align-items: flex-end;
      justify-content: center;
      padding: 0;
      opacity: 0;
      pointer-events: none;
      transition: opacity 0.22s ease;
    }
    .cm-backdrop.is-open {
      opacity: 1;
      pointer-events: auto;
    }
    @media (min-width: 860px) {
      .cm-backdrop {
        align-items: center;
        padding: 24px;
      }
    }
    .cm-sheet {
      position: relative;
      width: 100%;
      max-height: 92dvh;
      background: var(--bg-surface, #141824);
      border-top: 1px solid var(--border-gold, rgba(212, 175, 55, 0.35));
      border-radius: 22px 22px 0 0;
      box-shadow: 0 -16px 48px rgba(0, 0, 0, 0.65);
      display: flex;
      flex-direction: column;
      overflow: hidden;
      transform: translateY(28px);
      transition: transform 0.24s cubic-bezier(0.22, 1, 0.36, 1);
      color: var(--text-primary, #f3f5fa);
    }
    .cm-backdrop.is-open .cm-sheet {
      transform: translateY(0);
    }
    @media (min-width: 860px) {
      .cm-sheet {
        max-width: 980px;
        max-height: 88vh;
        border: 1px solid var(--border-gold, rgba(212, 175, 55, 0.35));
        border-radius: 20px;
        box-shadow: 0 24px 64px rgba(0, 0, 0, 0.72);
        transform: scale(0.96) translateY(10px);
      }
      .cm-backdrop.is-open .cm-sheet {
        transform: scale(1) translateY(0);
      }
    }
    .cm-drag-bar-wrap {
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 10px 16px 4px;
      cursor: grab;
      touch-action: none;
      flex-shrink: 0;
    }
    .cm-drag-pill {
      width: 42px;
      height: 5px;
      border-radius: 999px;
      background: rgba(255, 255, 255, 0.22);
    }
    @media (min-width: 860px) {
      .cm-drag-bar-wrap {
        display: none;
      }
    }
    .cm-top-bar {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 12px;
      padding: 8px 18px 12px;
      border-bottom: 1px solid var(--border-subtle, rgba(255, 255, 255, 0.08));
      flex-shrink: 0;
    }
    @media (min-width: 860px) {
      .cm-top-bar {
        padding: 16px 22px 14px;
      }
    }
    .cm-title-block {
      min-width: 0;
      flex: 1;
    }
    .cm-title {
      margin: 0;
      font-size: 19px;
      line-height: 1.2;
      font-weight: 800;
      color: var(--text-primary, #f3f5fa);
    }
    .cm-subtitle-row {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
      margin-top: 4px;
    }
    .cm-subtitle {
      font-size: 13px;
      color: var(--text-secondary, #c4cbe0);
    }
    .cm-copy-pill {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 600;
      background: var(--bg-elevated, #1c2233);
      border: 1px solid var(--border-subtle, rgba(255, 255, 255, 0.1));
      color: var(--text-secondary, #c4cbe0);
      cursor: pointer;
    }
    .cm-copy-pill:hover {
      border-color: var(--gold, #d4af37);
      color: var(--gold-bright, #f4d26b);
    }
    .cm-close-btn {
      width: 36px;
      height: 36px;
      border-radius: 50%;
      border: 1px solid var(--border-subtle, rgba(255, 255, 255, 0.12));
      background: var(--bg-elevated, #1c2233);
      color: var(--text-primary, #f3f5fa);
      font-size: 16px;
      font-weight: 700;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      flex-shrink: 0;
    }
    .cm-close-btn:hover {
      background: rgba(255, 255, 255, 0.15);
    }
    .cm-scroll-body {
      overflow-y: auto;
      -webkit-overflow-scrolling: touch;
      padding: 16px 18px calc(24px + var(--safe-bottom, env(safe-area-inset-bottom, 0px)));
      flex: 1;
    }
    @media (min-width: 860px) {
      .cm-scroll-body {
        padding: 20px 22px 24px;
      }
    }
    .cm-layout {
      display: grid;
      grid-template-columns: 1fr;
      gap: 18px;
    }
    @media (min-width: 860px) {
      .cm-layout {
        grid-template-columns: 290px minmax(0, 1fr);
        gap: 24px;
        align-items: start;
      }
    }
    .cm-left-col {
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 12px;
    }
    @media (min-width: 860px) {
      .cm-left-col {
        position: sticky;
        top: 0;
      }
    }
    .cm-holo-stage {
      perspective: 900px;
      width: min(240px, 68vw);
    }
    @media (min-width: 860px) {
      .cm-holo-stage {
        width: 100%;
      }
    }
    .cm-holo-card {
      position: relative;
      border-radius: 10px;
      overflow: hidden;
      aspect-ratio: 59 / 86;
      background: #0d101a;
      box-shadow: 0 14px 36px rgba(0, 0, 0, 0.65), 0 0 0 1px rgba(212, 175, 55, 0.25);
      transform-style: preserve-3d;
      transition: transform 0.18s ease-out;
      cursor: zoom-in;
      will-change: transform;
    }
    .cm-holo-card img {
      width: 100%;
      height: 100%;
      object-fit: cover;
      display: block;
    }
    .cm-holo-glare {
      position: absolute;
      inset: 0;
      pointer-events: none;
      opacity: 0;
      mix-blend-mode: color-dodge;
      background:
        radial-gradient(circle at var(--mx, 50%) var(--my, 50%), rgba(255, 255, 255, 0.42) 0%, rgba(212, 175, 55, 0.22) 26%, rgba(120, 210, 255, 0.16) 48%, transparent 72%),
        linear-gradient(125deg, rgba(255, 0, 150, 0.12), rgba(0, 220, 255, 0.14), rgba(255, 215, 0, 0.16));
      transition: opacity 0.2s ease;
    }
    .cm-holo-card.is-tilting .cm-holo-glare {
      opacity: 1;
    }
    .cm-owned-summary-badge {
      width: 100%;
      text-align: center;
      padding: 8px 12px;
      border-radius: var(--radius-md, 12px);
      font-size: 13px;
      font-weight: 700;
    }
    .cm-owned-summary-badge.is-owned {
      background: rgba(16, 185, 129, 0.16);
      border: 1px solid rgba(16, 185, 129, 0.4);
      color: #6ee7b7;
    }
    .cm-owned-summary-badge.is-missing {
      background: var(--bg-elevated, #1c2233);
      border: 1px solid var(--border-subtle, rgba(255, 255, 255, 0.08));
      color: var(--text-muted, #8b93a7);
    }
    .cm-prices-grid {
      display: grid;
      grid-template-columns: repeat(2, 1fr);
      gap: 8px;
      width: 100%;
    }
    .cm-price-box {
      padding: 8px 10px;
      border-radius: var(--radius-sm, 10px);
      background: var(--bg-elevated, #1c2233);
      border: 1px solid var(--border-subtle, rgba(255, 255, 255, 0.08));
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    .cm-price-label {
      font-size: 10px;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: var(--text-muted, #8b93a7);
      font-weight: 700;
    }
    .cm-price-val {
      font-size: 15px;
      font-weight: 800;
      color: var(--gold-bright, #f4d26b);
    }
    .cm-right-col {
      display: flex;
      flex-direction: column;
      gap: 16px;
      min-width: 0;
    }
    .cm-meta-chips {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
    }
    .cm-meta-pill {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 5px 10px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 700;
      background: var(--bg-elevated, #1c2233);
      border: 1px solid var(--border-subtle, rgba(255, 255, 255, 0.1));
      color: var(--text-primary, #f3f5fa);
    }
    .cm-archetype-btn {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 5px 11px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 700;
      background: rgba(212, 175, 55, 0.14);
      border: 1px solid rgba(212, 175, 55, 0.42);
      color: var(--gold-bright, #f4d26b);
      cursor: pointer;
    }
    .cm-archetype-btn:hover {
      background: rgba(212, 175, 55, 0.24);
    }
    .cm-ban-pill {
      background: rgba(231, 76, 60, 0.16);
      border-color: rgba(231, 76, 60, 0.45);
      color: #ff9c94;
    }
    .cm-stats-strip {
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
      padding: 10px 12px;
      border-radius: var(--radius-md, 12px);
      background: var(--bg-elevated, #1c2233);
      border: 1px solid var(--border-subtle, rgba(255, 255, 255, 0.08));
      font-size: 13px;
      font-weight: 700;
    }
    .cm-stats-strip span {
      display: inline-flex;
      align-items: center;
      gap: 4px;
    }
    .cm-stats-key {
      color: var(--text-muted, #8b93a7);
      font-weight: 600;
    }
    .cm-desc-box {
      padding: 12px 14px;
      border-radius: var(--radius-md, 12px);
      background: rgba(255, 255, 255, 0.03);
      border: 1px solid var(--border-subtle, rgba(255, 255, 255, 0.08));
      font-size: 13.5px;
      line-height: 1.58;
      color: var(--text-secondary, #d2d8ea);
      white-space: pre-line;
    }
    .cm-section {
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .cm-section-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      flex-wrap: wrap;
    }
    .cm-section-title {
      margin: 0;
      font-size: 14px;
      font-weight: 800;
      color: var(--gold-bright, #f4d26b);
      letter-spacing: 0.02em;
    }
    .cm-copy-opts-bar {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 8px;
      padding: 10px;
      border-radius: var(--radius-md, 12px);
      background: var(--bg-elevated, #1c2233);
      border: 1px solid rgba(212, 175, 55, 0.22);
    }
    @media (max-width: 480px) {
      .cm-copy-opts-bar {
        grid-template-columns: 1fr;
      }
    }
    .cm-opt-field {
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .cm-opt-label {
      font-size: 10px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: var(--text-muted, #8b93a7);
    }
    .cm-opt-field select {
      padding: 7px 8px !important;
      font-size: 12.5px !important;
    }
    .cm-print-list {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .cm-print-row {
      display: flex;
      flex-direction: column;
      gap: 8px;
      padding: 11px 12px;
      border-radius: var(--radius-md, 12px);
      background: var(--bg-elevated, #1c2233);
      border: 1px solid var(--border-subtle, rgba(255, 255, 255, 0.08));
      transition: border-color 0.15s ease;
    }
    .cm-print-row.is-preferred {
      border-color: var(--gold, #d4af37);
      background: linear-gradient(135deg, rgba(212, 175, 55, 0.12), rgba(28, 34, 51, 0.95));
    }
    .cm-print-row.is-in-folder {
      border-color: rgba(230, 184, 76, 0.55);
      background: linear-gradient(135deg, rgba(230, 184, 76, 0.11), rgba(28, 34, 51, 0.96));
    }
    .cm-print-row.is-owned-print {
      border-color: rgba(16, 185, 129, 0.38);
    }
    .cm-folders-box {
      display: flex;
      flex-direction: column;
      gap: 10px;
      padding: 13px 14px;
      border-radius: var(--radius-md, 12px);
      background: linear-gradient(145deg, rgba(230, 184, 76, 0.11), rgba(20, 26, 40, 0.96));
      border: 1px solid rgba(230, 184, 76, 0.42);
      box-shadow: 0 6px 20px rgba(0, 0, 0, 0.25);
    }
    .cm-folders-box-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .cm-folders-box-title {
      font-size: 13.5px;
      font-weight: 800;
      color: var(--gold-bright, #f7d774);
    }
    .cm-folders-box-count {
      font-size: 11px;
      font-weight: 700;
      color: var(--text-secondary, #a2b1c7);
      padding: 2px 8px;
      border-radius: 999px;
      background: rgba(255, 255, 255, 0.06);
    }
    .cm-folders-list {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .cm-folder-row {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 10px 11px;
      border-radius: 10px;
      background: rgba(10, 14, 24, 0.72);
      border: 1px solid rgba(255, 255, 255, 0.08);
    }
    .cm-folder-row.is-missing-folder {
      border-color: rgba(245, 158, 11, 0.45);
    }
    .cm-folder-row.is-owned-folder {
      border-color: rgba(16, 185, 129, 0.42);
    }
    .cm-folder-row-info {
      display: flex;
      flex-direction: column;
      gap: 5px;
      min-width: 0;
      flex: 1 1 190px;
    }
    .cm-folder-name-btn {
      background: none;
      border: 0;
      padding: 0;
      text-align: left;
      font-size: 13px;
      font-weight: 700;
      color: var(--text-primary, #f3f5fa);
      cursor: pointer;
    }
    .cm-folder-name-btn:hover {
      color: var(--gold-bright, #f7d774);
      text-decoration: underline;
    }
    .cm-folder-row-badges {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px;
    }
    .cm-folder-add-btn {
      white-space: nowrap;
      flex-shrink: 0;
    }
    .cm-print-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .cm-print-info {
      min-width: 0;
      flex: 1;
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .cm-print-badges {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px;
    }
    .cm-set-code {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 12px;
      font-weight: 800;
      color: var(--text-primary, #f3f5fa);
      background: rgba(255, 255, 255, 0.07);
      padding: 2px 6px;
      border-radius: 5px;
    }
    .cm-preferred-tag {
      font-size: 10px;
      font-weight: 800;
      text-transform: uppercase;
      padding: 2px 6px;
      border-radius: 999px;
      background: var(--gold, #d4af37);
      color: #0b0d14;
    }
    .cm-set-name {
      font-size: 13px;
      font-weight: 600;
      color: var(--text-secondary, #d2d8ea);
      line-height: 1.3;
    }
    .cm-print-bottom {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding-top: 6px;
      border-top: 1px solid rgba(255, 255, 255, 0.06);
    }
    .cm-jump-set-btn {
      font-size: 12px;
      font-weight: 600;
      color: var(--gold-bright, #f4d26b);
      background: none;
      border: none;
      padding: 2px 0;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 4px;
    }
    .cm-jump-set-btn:hover {
      text-decoration: underline;
    }
    .cm-variant-row {
      display: flex;
      flex-direction: column;
      gap: 8px;
      padding: 10px 12px;
      border-radius: var(--radius-md, 12px);
      background: rgba(16, 185, 129, 0.07);
      border: 1px solid rgba(16, 185, 129, 0.26);
    }
    .cm-variant-main {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      flex-wrap: wrap;
    }
    .cm-variant-tags {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px;
      font-size: 12px;
    }
    .cm-variant-tag {
      padding: 2px 7px;
      border-radius: 6px;
      background: rgba(255, 255, 255, 0.08);
      color: var(--text-primary, #f3f5fa);
      font-weight: 600;
      font-size: 11.5px;
    }
    .cm-variant-actions {
      display: flex;
      align-items: center;
      gap: 6px;
    }
    .cm-variant-editor {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 6px;
      padding-top: 8px;
      border-top: 1px solid rgba(255, 255, 255, 0.08);
    }
    @media (max-width: 480px) {
      .cm-variant-editor {
        grid-template-columns: 1fr;
      }
    }
    .cm-variant-editor-actions {
      grid-column: 1 / -1;
      display: flex;
      justify-content: flex-end;
      gap: 8px;
      margin-top: 4px;
    }
    .cm-art-lightbox {
      position: fixed;
      inset: 0;
      z-index: 1200;
      background: rgba(3, 5, 10, 0.92);
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 20px;
      cursor: zoom-out;
    }
    .cm-art-lightbox img {
      max-width: min(92vw, 440px);
      max-height: 86dvh;
      border-radius: 12px;
      box-shadow: 0 20px 60px rgba(0, 0, 0, 0.8);
    }
  `;
  document.head.appendChild(style);
}

function getCardNameIt(card) {
  return card?.name_it || card?.name || 'Carta sconosciuta';
}

function getCardNameEn(card) {
  const it = getCardNameIt(card);
  const en = card?.name_en || card?.en_name || (card?.name_it && card?.name !== card?.name_it ? card.name : '');
  if (!en || en.toLowerCase() === it.toLowerCase()) return '';
  return en;
}

function normalizeVariant(v) {
  return {
    raw: v,
    setName: v?.setName ?? v?.set_name ?? '',
    setCode: v?.setCode ?? v?.set_code ?? '',
    rarity: v?.rarity ?? v?.set_rarity ?? 'Common',
    setPrice: v?.setPrice ?? v?.set_price ?? 0,
    quantity: Number(v?.quantity ?? v?.qty ?? 0),
    condition: v?.condition || 'NM',
    edition: v?.edition || '1st',
    language: v?.language || 'IT',
    notes: v?.notes || '',
  };
}

function variantToSetEntry(nv) {
  if (!nv.setName && !nv.setCode) return null;
  return {
    set_name: nv.setName,
    set_code: nv.setCode,
    set_rarity: nv.rarity,
    set_price: nv.setPrice || 0,
  };
}

function isPrintingPreferred(s) {
  const { setName, setCode, rarity } = preferredContext;
  if (!setName && !setCode && !rarity) return false;
  if (setCode && s.set_code && matchSetCodes(s.set_code, setCode)) {
    if (!rarity || String(s.set_rarity || '').toLowerCase().includes(rarity.toLowerCase())) {
      return true;
    }
  }
  if (setName && String(s.set_name || '').toLowerCase() === setName.toLowerCase()) {
    if (rarity) {
      return String(s.set_rarity || '').toLowerCase().includes(rarity.toLowerCase());
    }
    return true;
  }
  return false;
}

function getSortedPrintings(card) {
  const rawSets = Array.isArray(card?.card_sets) ? card.card_sets : [];
  const filtered = printFilterQuery.trim()
    ? rawSets.filter((s) => {
        const needle = printFilterQuery.trim().toLowerCase();
        return (
          String(s.set_name || '').toLowerCase().includes(needle) ||
          String(s.set_code || '').toLowerCase().includes(needle) ||
          String(s.set_rarity || '').toLowerCase().includes(needle)
        );
      })
    : rawSets;

  return filtered
    .map((s, originalIdx) => {
      const preferred = isPrintingPreferred(s);
      const inFolder = Boolean(store.hasFolder?.(s.set_name));
      const ownedQty = store.getSetCardQty(s.set_name, card.id, s.set_code, s.set_rarity);
      const rInfo = getRarityInfo(s.set_rarity);
      return { s, originalIdx, preferred, inFolder, ownedQty, rInfo };
    })
    .sort((a, b) => {
      if (a.preferred !== b.preferred) return a.preferred ? -1 : 1;
      if (a.inFolder !== b.inFolder) return a.inFolder ? -1 : 1;
      if ((a.ownedQty > 0) !== (b.ownedQty > 0)) return a.ownedQty > 0 ? -1 : 1;
      if (b.rInfo.tier !== a.rInfo.tier) return b.rInfo.tier - a.rInfo.tier;
      return String(a.s.set_name || '').localeCompare(String(b.s.set_name || ''), 'it');
    });
}

function renderFoldersStatusBoxHtml(card) {
  const status = store.getCardFolderStatus?.(card);
  const inFolders = status?.inFolders || [];
  renderedFolderStatuses = inFolders;

  if (inFolders.length === 0) {
    return `<div id="cm-folders-status-box" hidden></div>`;
  }

  return `
    <section class="cm-folders-box" id="cm-folders-status-box" aria-label="Stato nelle Cartelle di Alfredo">
      <div class="cm-folders-box-head">
        <span class="cm-folders-box-title">📁 Stato nelle Cartelle di Alfredo</span>
        <span class="cm-folders-box-count">${inFolders.length} ${inFolders.length === 1 ? 'cartella' : 'cartelle'}</span>
      </div>
      <div class="cm-folders-list">
        ${inFolders
          .map((f, idx) => {
            const targetCode = f.cardSetCode || f.setCode || f.setName;
            const badgeHtml = !f.isMissing
              ? `<span class="folder-pill-owned">🟢 GIÀ PRESENTE (${f.ownedQty}x)</span>`
              : `<span class="folder-pill-missing">🟡 TI MANCA IN QUESTA CARTELLA</span>`;
            return `
              <div class="cm-folder-row ${f.isMissing ? 'is-missing-folder' : 'is-owned-folder'}">
                <div class="cm-folder-row-info">
                  <button type="button" class="cm-folder-name-btn" data-jump-set="${escapeHtml(f.setName)}" title="Apri cartella ${escapeHtml(f.setName)}">
                    ${escapeHtml(f.setName)}
                  </button>
                  <div class="cm-folder-row-badges">
                    ${badgeHtml}
                    ${f.cardSetCode ? `<span class="cm-set-code">${escapeHtml(f.cardSetCode)}</span>` : ''}
                  </div>
                </div>
                <button type="button" class="btn ${f.isMissing ? 'btn-primary' : 'btn-outline'} btn-sm cm-folder-add-btn" data-folder-add-idx="${idx}">
                  ＋1 Aggiungi a ${escapeHtml(targetCode)}
                </button>
              </div>
            `;
          })
          .join('')}
      </div>
    </section>
  `;
}

async function copyTextToClipboard(text, successMsg) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
    } else {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    showToast(successMsg, 'success', 1800);
  } catch {
    showToast('Impossibile copiare negli appunti', 'error');
  }
}

function buildBanlistHtml(card) {
  const banTcg = card?.banlist_info?.ban_tcg;
  if (!banTcg) return '';
  const map = {
    Banned: '🚫 Proibita (TCG)',
    Limited: '⚠️ Limitata a 1 (TCG)',
    'Semi-Limited': '⚠️ Semi-Limitata a 2 (TCG)',
  };
  return `<span class="cm-meta-pill cm-ban-pill">${escapeHtml(map[banTcg] || banTcg)}</span>`;
}

function buildStatsStripHtml(card) {
  const typeStr = String(card?.type || '');
  const isSpellOrTrap = typeStr.includes('Spell') || typeStr.includes('Trap');
  if (isSpellOrTrap) return '';

  const bits = [];
  if (card?.linkval != null) {
    bits.push(`<span><span class="cm-stats-key">LINK</span> ${escapeHtml(card.linkval)}</span>`);
    if (Array.isArray(card.linkmarkers) && card.linkmarkers.length) {
      bits.push(`<span><span class="cm-stats-key">Frecce</span> ${escapeHtml(card.linkmarkers.join(' · '))}</span>`);
    }
  } else if (card?.level != null) {
    const label = typeStr.includes('XYZ') ? 'Rango' : 'Livello';
    const icon = typeStr.includes('XYZ') ? '☆' : '★';
    bits.push(`<span><span class="cm-stats-key">${label}</span> ${icon} ${escapeHtml(card.level)}</span>`);
  }
  if (card?.scale != null) {
    bits.push(`<span><span class="cm-stats-key">Scala Pendulum</span> ◆ ${escapeHtml(card.scale)}</span>`);
  }
  if (card?.atk != null) {
    const atkVal = Number(card.atk) < 0 ? '?' : card.atk;
    bits.push(`<span><span class="cm-stats-key">ATK</span> ${escapeHtml(atkVal)}</span>`);
  }
  if (card?.def != null && card?.linkval == null) {
    const defVal = Number(card.def) < 0 ? '?' : card.def;
    bits.push(`<span><span class="cm-stats-key">DEF</span> ${escapeHtml(defVal)}</span>`);
  }
  if (!bits.length) return '';
  return `<div class="cm-stats-strip">${bits.join('')}</div>`;
}

function renderOwnedVariantsHtml(card) {
  const variants = (store.getCardVariants(card.id) || []).map(normalizeVariant).filter((v) => v.quantity > 0);
  renderedVariants = variants;
  if (!variants.length) {
    return `
      <div class="cm-section" id="cm-variants-section">
        <div class="cm-section-head">
          <h4 class="cm-section-title">📦 Le tue Copie in Collezione (0)</h4>
        </div>
        <div style="font-size:12.5px;color:var(--text-muted);padding:10px 12px;border-radius:10px;background:rgba(255,255,255,0.02);border:1px dashed rgba(255,255,255,0.1)">
          Non hai ancora copie registrate di questa carta. Scegli lingua/edizione/condizione e premi <strong>+</strong> su una stampa sopra!
        </div>
      </div>
    `;
  }

  const totalCopies = variants.reduce((sum, v) => sum + v.quantity, 0);

  return `
    <div class="cm-section" id="cm-variants-section">
      <div class="cm-section-head">
        <h4 class="cm-section-title">📦 Le tue Copie in Collezione (${totalCopies})</h4>
      </div>
      <div class="cm-print-list">
        ${variants
          .map((v, idx) => {
            const rInfo = getRarityInfo(v.rarity);
            const langObj = LANG_MAP.get(v.language) || { flag: '🌐', code: v.language };
            const edObj = EDITION_MAP.get(v.edition) || { label: v.edition };
            const condObj = CONDITION_MAP.get(v.condition) || { code: v.condition, label: v.condition };
            const isEditing = editingVariantIdx === idx;

            return `
              <div class="cm-variant-row" data-variant-idx="${idx}">
                <div class="cm-variant-main">
                  <div class="cm-print-info">
                    <div class="cm-print-badges">
                      ${v.setCode ? `<span class="cm-set-code">${escapeHtml(v.setCode)}</span>` : ''}
                      <span class="rarity-badge ${escapeHtml(rInfo.css)}">${escapeHtml(rInfo.label)}</span>
                    </div>
                    <div class="cm-set-name">${escapeHtml(v.setName || 'Copia generica')}</div>
                    <div class="cm-variant-tags">
                      <span class="cm-variant-tag">${langObj.flag} ${escapeHtml(v.language)}</span>
                      <span class="cm-variant-tag">${escapeHtml(edObj.label)}</span>
                      <span class="cm-variant-tag">${escapeHtml(condObj.code)}</span>
                    </div>
                  </div>
                  <div class="cm-variant-actions">
                    <div class="qty-stepper">
                      <button type="button" class="qty-btn" data-v-action="dec" data-v-idx="${idx}" aria-label="Rimuovi copia">−</button>
                      <span style="min-width:22px;text-align:center;font-weight:800;font-size:13px">${v.quantity}</span>
                      <button type="button" class="qty-btn" data-v-action="inc" data-v-idx="${idx}" aria-label="Aggiungi copia">+</button>
                    </div>
                    <button type="button" class="btn btn-ghost btn-sm" data-v-action="edit" data-v-idx="${idx}" title="Modifica lingua/condizione/edizione" aria-label="Modifica variante">✏️</button>
                    <button type="button" class="btn btn-danger btn-sm" data-v-action="remove" data-v-idx="${idx}" title="Rimuovi variante" aria-label="Rimuovi variante">🗑</button>
                  </div>
                </div>
                ${
                  isEditing
                    ? `
                  <div class="cm-variant-editor" data-editor-idx="${idx}">
                    <label class="cm-opt-field">
                      <span class="cm-opt-label">Lingua</span>
                      <select class="select" data-edit-field="language">
                        ${LANGUAGES.map((l) => `<option value="${escapeHtml(l.code)}"${l.code === v.language ? ' selected' : ''}>${escapeHtml(l.label)}</option>`).join('')}
                      </select>
                    </label>
                    <label class="cm-opt-field">
                      <span class="cm-opt-label">Edizione</span>
                      <select class="select" data-edit-field="edition">
                        ${EDITIONS.map((ed) => `<option value="${escapeHtml(ed.code)}"${ed.code === v.edition ? ' selected' : ''}>${escapeHtml(ed.label)}</option>`).join('')}
                      </select>
                    </label>
                    <label class="cm-opt-field">
                      <span class="cm-opt-label">Condizione</span>
                      <select class="select" data-edit-field="condition">
                        ${CONDITIONS.map((c) => `<option value="${escapeHtml(c.code)}"${c.code === v.condition ? ' selected' : ''}>${escapeHtml(c.label)}</option>`).join('')}
                      </select>
                    </label>
                    <div class="cm-variant-editor-actions">
                      <button type="button" class="btn btn-ghost btn-sm" data-v-action="cancel-edit">Annulla</button>
                      <button type="button" class="btn btn-primary btn-sm" data-v-action="save-edit" data-v-idx="${idx}">Salva modifica</button>
                    </div>
                  </div>
                `
                    : ''
                }
              </div>
            `;
          })
          .join('')}
      </div>
    </div>
  `;
}

function renderPrintingsListHtml(card) {
  const allSets = Array.isArray(card?.card_sets) ? card.card_sets : [];

  if (allSets.length === 0) {
    const genericQty = store.getCardTotalQty(card.id);
    return `
      <div class="cm-print-list">
        <div class="cm-print-row${genericQty > 0 ? ' is-owned-print' : ''}">
          <div class="cm-print-top">
            <div class="cm-print-info">
              <div class="cm-set-name">Copia Generica (Nessuna espansione TCG elencata)</div>
            </div>
            <div class="qty-stepper">
              <button type="button" class="qty-btn" data-p-action="dec" data-p-idx="-1"${genericQty <= 0 ? ' disabled' : ''}>−</button>
              <span style="min-width:22px;text-align:center;font-weight:800;font-size:13px">${genericQty}</span>
              <button type="button" class="qty-btn" data-p-action="inc" data-p-idx="-1">+</button>
            </div>
          </div>
        </div>
      </div>
    `;
  }

  const sorted = getSortedPrintings(card);
  if (sorted.length === 0) {
    return `<div style="font-size:12.5px;color:var(--text-muted);padding:12px;text-align:center">Nessuna stampa corrisponde a "${escapeHtml(printFilterQuery)}".</div>`;
  }

  return `
    <div class="cm-print-list">
      ${sorted
        .map(({ s, originalIdx, preferred, inFolder, ownedQty, rInfo }) => {
          const printPrice = Number(s.set_price) > 0 ? Number(s.set_price) : getCardPriceEur(card, s);
          const folderTag = inFolder
            ? (ownedQty > 0
                ? `<span class="folder-pill-owned">📁 In Cartella (${ownedQty}x)</span>`
                : `<span class="folder-pill-missing">📁 Manca in Cartella</span>`)
            : '';
          return `
            <div class="cm-print-row${preferred ? ' is-preferred' : ''}${inFolder ? ' is-in-folder' : ''}${ownedQty > 0 ? ' is-owned-print' : ''}">
              <div class="cm-print-top">
                <div class="cm-print-info">
                  <div class="cm-print-badges">
                    ${s.set_code ? `<span class="cm-set-code">${escapeHtml(s.set_code)}</span>` : ''}
                    <span class="rarity-badge ${escapeHtml(rInfo.css)}">${escapeHtml(rInfo.label)}</span>
                    ${preferred ? `<span class="cm-preferred-tag">Selezionata</span>` : ''}
                    ${folderTag}
                  </div>
                  <div class="cm-set-name">${escapeHtml(s.set_name || 'Espansione sconosciuta')}</div>
                </div>
                <div class="qty-stepper">
                  <button type="button" class="qty-btn" data-p-action="dec" data-p-idx="${originalIdx}" aria-label="Rimuovi copia da ${escapeHtml(s.set_name || '')}"${ownedQty <= 0 ? ' disabled' : ''}>−</button>
                  <span style="min-width:22px;text-align:center;font-weight:800;font-size:13px">${ownedQty}</span>
                  <button type="button" class="qty-btn" data-p-action="inc" data-p-idx="${originalIdx}" aria-label="Aggiungi copia da ${escapeHtml(s.set_name || '')}">+</button>
                </div>
              </div>
              <div class="cm-print-bottom">
                <span style="font-size:12px;font-weight:700;color:var(--gold-bright, #f4d26b)">
                  ${printPrice > 0 ? escapeHtml(formatEur(printPrice)) : 'Prezzo n/d'}
                </span>
                ${
                  s.set_name
                    ? `<button type="button" class="cm-jump-set-btn" data-jump-set="${escapeHtml(s.set_name)}">Vai all'espansione →</button>`
                    : ''
                }
              </div>
            </div>
          `;
        })
        .join('')}
    </div>
  `;
}

function renderModalContent({ animateIn = false } = {}) {
  if (!rootEl || !activeCard) return;

  const card = activeCard;
  const scrollEl = rootEl.querySelector('.cm-scroll-body');
  const prevScrollTop = scrollEl ? scrollEl.scrollTop : 0;

  const nameIt = getCardNameIt(card);
  const nameEn = getCardNameEn(card);
  const passcode = String(card.id || '').padStart(8, '0');
  const fullImg = getCardImageUrl(card.id, 'full');
  const fallbackImg = getDirectCardImageUrl(card.id, 'full');
  const totalOwned = store.getCardTotalQty(card.id);

  const cmPrice = Number(card?.card_prices?.[0]?.cardmarket_price || 0);
  const tcgPrice = Number(card?.card_prices?.[0]?.tcgplayer_price || 0);
  const effectiveEur = cmPrice > 0 ? cmPrice : getCardPriceEur(card);

  const attrMeta = card?.attribute ? ATTRIBUTES_IT[String(card.attribute).toUpperCase()] : null;
  const raceLabel = RACE_LABEL_MAP.get(String(card?.race || '').toLowerCase()) || card?.race || '';
  const typeLabel = card?.humanReadableCardType || card?.type || '';
  const totalPrints = Array.isArray(card?.card_sets) ? card.card_sets.length : 0;

  rootEl.innerHTML = `
    <div class="modal-backdrop cm-backdrop${isOpen && !animateIn ? ' is-open' : ''}" id="cm-backdrop" role="dialog" aria-modal="true" aria-labelledby="cm-card-title">
      <div class="modal-sheet cm-sheet" id="cm-sheet">
        <div class="cm-drag-bar-wrap" id="cm-drag-handle" aria-hidden="true">
          <div class="cm-drag-pill"></div>
        </div>

        <header class="cm-top-bar">
          <div class="cm-title-block">
            <h2 class="cm-title" id="cm-card-title">${escapeHtml(nameIt)}</h2>
            <div class="cm-subtitle-row">
              ${nameEn ? `<span class="cm-subtitle">${escapeHtml(nameEn)}</span>` : ''}
              <button type="button" class="cm-copy-pill" data-copy-text="${escapeHtml(nameEn || nameIt)}" data-copy-label="Nome copiato!">
                📋 ${nameEn ? 'Copia EN' : 'Copia nome'}
              </button>
              <button type="button" class="cm-copy-pill" data-copy-text="${escapeHtml(passcode)}" data-copy-label="Passcode #${escapeHtml(passcode)} copiato!">
                #${escapeHtml(passcode)}
              </button>
            </div>
          </div>
          <button type="button" class="cm-close-btn" id="cm-close-btn" aria-label="Chiudi dettaglio carta">✕</button>
        </header>

        <div class="cm-scroll-body">
          <div class="cm-layout">
            <aside class="cm-left-col">
              <div class="cm-holo-stage">
                <div class="cm-holo-card" id="cm-holo-card" title="Tocca per ingrandire l'artwork">
                  <img
                    src="${escapeHtml(fullImg)}"
                    data-fallback="${escapeHtml(fallbackImg)}"
                    alt="${escapeHtml(nameIt)}"
                    onerror="if(this.dataset.fallback && this.src !== this.dataset.fallback){this.src=this.dataset.fallback;this.dataset.fallback='';}"
                  />
                  <div class="cm-holo-glare"></div>
                </div>
              </div>

              <div class="cm-owned-summary-badge ${totalOwned > 0 ? 'is-owned' : 'is-missing'}" id="cm-owned-summary">
                ${totalOwned > 0 ? `✓ Possiedi ${totalOwned} ${totalOwned === 1 ? 'copia' : 'copie'} in collezione` : 'Non ancora in collezione'}
              </div>

              <div class="cm-prices-grid">
                <div class="cm-price-box">
                  <span class="cm-price-label">Cardmarket (€)</span>
                  <span class="cm-price-val">${effectiveEur > 0 ? escapeHtml(formatEur(effectiveEur)) : '—'}</span>
                </div>
                <div class="cm-price-box">
                  <span class="cm-price-label">TCGPlayer ($)</span>
                  <span class="cm-price-val">${tcgPrice > 0 ? `$${tcgPrice.toFixed(2)}` : '—'}</span>
                </div>
              </div>
            </aside>

            <div class="cm-right-col">
              ${renderFoldersStatusBoxHtml(card)}

              <div class="cm-meta-chips">
                ${typeLabel ? `<span class="cm-meta-pill">${escapeHtml(typeLabel)}</span>` : ''}
                ${
                  attrMeta
                    ? `<span class="cm-meta-pill"><span style="width:9px;height:9px;border-radius:50%;background:${attrMeta.color};display:inline-block"></span>${escapeHtml(attrMeta.label)}</span>`
                    : ''
                }
                ${raceLabel ? `<span class="cm-meta-pill">${escapeHtml(raceLabel)}</span>` : ''}
                ${buildBanlistHtml(card)}
                ${
                  card?.archetype
                    ? `<button type="button" class="cm-archetype-btn" id="cm-archetype-btn" data-archetype="${escapeHtml(card.archetype)}">✦ Archetipo: ${escapeHtml(card.archetype)} →</button>`
                    : ''
                }
              </div>

              ${buildStatsStripHtml(card)}

              ${
                card?.desc
                  ? `<div class="cm-desc-box">${escapeHtml(card.desc)}</div>`
                  : ''
              }

              <section class="cm-section">
                <div class="cm-section-head">
                  <h4 class="cm-section-title">✨ Aggiungi / Gestisci Copie per Espansione (${totalPrints})</h4>
                </div>

                <div class="cm-copy-opts-bar" aria-label="Opzioni predefinite per aggiunta copie">
                  <label class="cm-opt-field">
                    <span class="cm-opt-label">Lingua (+1)</span>
                    <select id="cm-opt-lang" class="select">
                      ${LANGUAGES.map((l) => `<option value="${escapeHtml(l.code)}"${l.code === copyOpts.language ? ' selected' : ''}>${escapeHtml(l.label)}</option>`).join('')}
                    </select>
                  </label>
                  <label class="cm-opt-field">
                    <span class="cm-opt-label">Edizione (+1)</span>
                    <select id="cm-opt-ed" class="select">
                      ${EDITIONS.map((ed) => `<option value="${escapeHtml(ed.code)}"${ed.code === copyOpts.edition ? ' selected' : ''}>${escapeHtml(ed.label)}</option>`).join('')}
                    </select>
                  </label>
                  <label class="cm-opt-field">
                    <span class="cm-opt-label">Condizione (+1)</span>
                    <select id="cm-opt-cond" class="select">
                      ${CONDITIONS.map((c) => `<option value="${escapeHtml(c.code)}"${c.code === copyOpts.condition ? ' selected' : ''}>${escapeHtml(c.label)}</option>`).join('')}
                    </select>
                  </label>
                </div>

                ${
                  totalPrints > 6
                    ? `<input id="cm-print-filter" class="input" type="search" value="${escapeHtml(printFilterQuery)}" placeholder="Filtra tra ${totalPrints} stampe per set, codice o rarità..." autocomplete="off" />`
                    : ''
                }

                <div id="cm-printings-container">
                  ${renderPrintingsListHtml(card)}
                </div>
              </section>

              ${renderOwnedVariantsHtml(card)}
            </div>
          </div>
        </div>
      </div>
    </div>
    ${
      artZoomed
        ? `
      <div class="cm-art-lightbox" id="cm-art-lightbox" role="button" aria-label="Chiudi anteprima ingrandita">
        <img
          src="${escapeHtml(fullImg)}"
          data-fallback="${escapeHtml(fallbackImg)}"
          alt="${escapeHtml(nameIt)}"
          onerror="if(this.dataset.fallback && this.src !== this.dataset.fallback){this.src=this.dataset.fallback;this.dataset.fallback='';}"
        />
      </div>
    `
        : ''
    }
  `;

  // Restore scroll position when refreshing in-place after collection updates
  const newScrollEl = rootEl.querySelector('.cm-scroll-body');
  if (newScrollEl && prevScrollTop > 0) {
    newScrollEl.scrollTop = prevScrollTop;
  }

  bindModalInteractiveHandlers();
}

function updateDynamicSectionsInPlace() {
  if (!rootEl || !isOpen || !activeCard) return;
  const totalOwned = store.getCardTotalQty(activeCard.id);
  const summary = rootEl.querySelector('#cm-owned-summary');
  if (summary) {
    summary.className = `cm-owned-summary-badge ${totalOwned > 0 ? 'is-owned' : 'is-missing'}`;
    summary.textContent =
      totalOwned > 0
        ? `✓ Possiedi ${totalOwned} ${totalOwned === 1 ? 'copia' : 'copie'} in collezione`
        : 'Non ancora in collezione';
  }
  const foldersBox = rootEl.querySelector('#cm-folders-status-box');
  if (foldersBox) {
    foldersBox.outerHTML = renderFoldersStatusBoxHtml(activeCard);
  }
  const printContainer = rootEl.querySelector('#cm-printings-container');
  if (printContainer) {
    printContainer.innerHTML = renderPrintingsListHtml(activeCard);
  }
  const variantsSection = rootEl.querySelector('#cm-variants-section');
  if (variantsSection) {
    variantsSection.outerHTML = renderOwnedVariantsHtml(activeCard);
  }
}

function bindHoloInteraction() {
  const holoCard = rootEl?.querySelector('#cm-holo-card');
  if (!holoCard) return;

  const updateTilt = (clientX, clientY) => {
    const rect = holoCard.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const px = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    const py = Math.max(0, Math.min(1, (clientY - rect.top) / rect.height));
    const rotY = (px - 0.5) * 18;
    const rotX = (0.5 - py) * 18;
    holoCard.classList.add('is-tilting');
    holoCard.style.transform = `rotateX(${rotX.toFixed(2)}deg) rotateY(${rotY.toFixed(2)}deg) scale(1.02)`;
    holoCard.style.setProperty('--mx', `${(px * 100).toFixed(1)}%`);
    holoCard.style.setProperty('--my', `${(py * 100).toFixed(1)}%`);
  };

  const resetTilt = () => {
    holoCard.classList.remove('is-tilting');
    holoCard.style.transform = 'rotateX(0deg) rotateY(0deg) scale(1)';
  };

  holoCard.addEventListener('pointermove', (e) => {
    if (e.pointerType === 'mouse' || e.buttons > 0) {
      updateTilt(e.clientX, e.clientY);
    }
  });
  holoCard.addEventListener('pointerleave', resetTilt);
  holoCard.addEventListener('pointercancel', resetTilt);
  holoCard.addEventListener('click', () => {
    artZoomed = true;
    renderModalContent();
  });
}

function bindSwipeDownToClose() {
  const handle = rootEl?.querySelector('#cm-drag-handle');
  const sheet = rootEl?.querySelector('#cm-sheet');
  if (!handle || !sheet) return;

  let startY = 0;
  let currentDelta = 0;

  handle.addEventListener('touchstart', (e) => {
    if (!e.touches.length) return;
    startY = e.touches[0].clientY;
    currentDelta = 0;
    sheet.style.transition = 'none';
  }, { passive: true });

  handle.addEventListener('touchmove', (e) => {
    if (!e.touches.length) return;
    currentDelta = Math.max(0, e.touches[0].clientY - startY);
    sheet.style.transform = `translateY(${currentDelta}px)`;
  }, { passive: true });

  handle.addEventListener('touchend', () => {
    sheet.style.transition = '';
    if (currentDelta > 90) {
      closeModal();
    } else {
      sheet.style.transform = '';
    }
  });
}

async function handleFolderQuickAdd(folderIdx) {
  if (!activeCard) return;
  const folderEntry = renderedFolderStatuses[folderIdx];
  if (!folderEntry) return;
  try {
    await store.adjustCard({
      card: activeCard,
      setEntry: folderEntry.primaryPrint,
      quantityDelta: 1,
      condition: copyOpts.condition,
      edition: copyOpts.edition,
      language: copyOpts.language,
    });
    const codeLabel = folderEntry.cardSetCode || folderEntry.setCode || folderEntry.setName;
    showToast(`+1 ${getCardNameIt(activeCard)} aggiunta a ${codeLabel}!`, 'success', 2000);
  } catch (err) {
    showToast(err?.message || 'Errore aggiunta in cartella', 'error');
  }
}

async function handlePrintingStepper(printingIdx, delta) {
  if (!activeCard) return;
  const sets = Array.isArray(activeCard.card_sets) ? activeCard.card_sets : [];
  const setEntry = printingIdx >= 0 ? sets[printingIdx] || null : null;

  try {
    if (delta > 0) {
      await store.adjustCard({
        card: activeCard,
        setEntry,
        quantityDelta: 1,
        condition: copyOpts.condition,
        edition: copyOpts.edition,
        language: copyOpts.language,
      });
      const rShort = setEntry ? ` (${getRarityInfo(setEntry.set_rarity).short})` : '';
      showToast(`+1 ${getCardNameIt(activeCard)}${rShort} · ${copyOpts.language} ${copyOpts.condition}`, 'success', 1900);
      return;
    }

    // Decrement: try exact selected options first, else fallback to any owned variant of this printing
    const allVariants = (store.getCardVariants(activeCard.id) || []).map(normalizeVariant).filter((v) => v.quantity > 0);
    const matchingPrintVariants = setEntry
      ? allVariants.filter(
          (v) =>
            v.setName === setEntry.set_name &&
            (!setEntry.set_code || v.setCode === setEntry.set_code) &&
            (!setEntry.set_rarity || v.rarity === setEntry.set_rarity)
        )
      : allVariants;

    const exactOptMatch = matchingPrintVariants.find(
      (v) => v.language === copyOpts.language && v.edition === copyOpts.edition && v.condition === copyOpts.condition
    );
    const target = exactOptMatch || matchingPrintVariants[0];
    if (!target) return;

    await store.adjustCard({
      card: activeCard,
      setEntry: variantToSetEntry(target),
      quantityDelta: -1,
      condition: target.condition,
      edition: target.edition,
      language: target.language,
      notes: target.notes,
    });
    showToast(`−1 ${getCardNameIt(activeCard)}`, 'info', 1700);
  } catch (err) {
    showToast(err?.message || 'Errore aggiornamento copie', 'error');
  }
}

async function handleVariantAction(action, idx, rowEl) {
  if (!activeCard) return;
  const variants = renderedVariants.length
    ? renderedVariants
    : (store.getCardVariants(activeCard.id) || []).map(normalizeVariant).filter((v) => v.quantity > 0);

  if (action === 'cancel-edit') {
    editingVariantIdx = null;
    updateDynamicSectionsInPlace();
    return;
  }

  const target = variants[idx];
  if (!target) return;

  try {
    if (action === 'inc' || action === 'dec') {
      await store.adjustCard({
        card: activeCard,
        setEntry: variantToSetEntry(target),
        quantityDelta: action === 'inc' ? 1 : -1,
        condition: target.condition,
        edition: target.edition,
        language: target.language,
        notes: target.notes,
      });
      return;
    }

    if (action === 'edit') {
      editingVariantIdx = editingVariantIdx === idx ? null : idx;
      updateDynamicSectionsInPlace();
      return;
    }

    if (action === 'remove') {
      await store.setExactQuantity({
        card: activeCard,
        setEntry: variantToSetEntry(target),
        quantity: 0,
        condition: target.condition,
        edition: target.edition,
        language: target.language,
        notes: target.notes,
      });
      editingVariantIdx = null;
      showToast('Variante rimossa dalla collezione', 'info', 1800);
      return;
    }

    if (action === 'save-edit') {
      const editor = rowEl?.querySelector(`[data-editor-idx="${idx}"]`);
      if (!editor) return;
      const newLang = editor.querySelector('[data-edit-field="language"]')?.value || target.language;
      const newEd = editor.querySelector('[data-edit-field="edition"]')?.value || target.edition;
      const newCond = editor.querySelector('[data-edit-field="condition"]')?.value || target.condition;

      if (newLang === target.language && newEd === target.edition && newCond === target.condition) {
        editingVariantIdx = null;
        updateDynamicSectionsInPlace();
        return;
      }

      const se = variantToSetEntry(target);
      // Remove old variant key, then add same quantity under updated attributes
      await store.setExactQuantity({
        card: activeCard,
        setEntry: se,
        quantity: 0,
        condition: target.condition,
        edition: target.edition,
        language: target.language,
        notes: target.notes,
      });
      await store.adjustCard({
        card: activeCard,
        setEntry: se,
        quantityDelta: target.quantity,
        condition: newCond,
        edition: newEd,
        language: newLang,
        notes: target.notes,
      });
      editingVariantIdx = null;
      showToast('Copia aggiornata!', 'success', 1800);
    }
  } catch (err) {
    showToast(err?.message || 'Errore nella modifica della variante', 'error');
  }
}

function bindModalInteractiveHandlers() {
  if (!rootEl) return;

  bindHoloInteraction();
  bindSwipeDownToClose();

  rootEl.querySelector('#cm-close-btn')?.addEventListener('click', closeModal);

  rootEl.querySelector('#cm-backdrop')?.addEventListener('click', (e) => {
    if (e.target.id === 'cm-backdrop') {
      closeModal();
    }
  });

  rootEl.querySelector('#cm-art-lightbox')?.addEventListener('click', () => {
    artZoomed = false;
    renderModalContent();
  });

  rootEl.querySelector('#cm-opt-lang')?.addEventListener('change', (e) => {
    copyOpts.language = e.target.value;
  });
  rootEl.querySelector('#cm-opt-ed')?.addEventListener('change', (e) => {
    copyOpts.edition = e.target.value;
  });
  rootEl.querySelector('#cm-opt-cond')?.addEventListener('change', (e) => {
    copyOpts.condition = e.target.value;
  });

  rootEl.querySelector('#cm-print-filter')?.addEventListener('input', (e) => {
    printFilterQuery = e.target.value;
    const container = rootEl.querySelector('#cm-printings-container');
    if (container && activeCard) {
      container.innerHTML = renderPrintingsListHtml(activeCard);
    }
  });

  // Delegated clicks inside sheet
  rootEl.querySelector('#cm-sheet')?.addEventListener('click', (e) => {
    // Copy name or passcode
    const copyBtn = e.target.closest('button[data-copy-text]');
    if (copyBtn) {
      copyTextToClipboard(copyBtn.dataset.copyText, copyBtn.dataset.copyLabel || 'Copiato!');
      return;
    }

    // Archetype search jump
    const archBtn = e.target.closest('#cm-archetype-btn');
    if (archBtn) {
      const archetype = archBtn.dataset.archetype;
      closeModal();
      navigateTo('search', { archetype });
      return;
    }

    // Jump to expansion
    const jumpBtn = e.target.closest('button[data-jump-set]');
    if (jumpBtn) {
      const setName = jumpBtn.dataset.jumpSet;
      closeModal();
      navigateTo('expansions');
      vaultBus.emit(VAULT_EVENTS.OPEN_EXPANSION, { setName });
      return;
    }

    // Direct +1 into one of Alfredo's Folders
    const folderAddBtn = e.target.closest('button[data-folder-add-idx]');
    if (folderAddBtn) {
      const idx = Number(folderAddBtn.dataset.folderAddIdx);
      handleFolderQuickAdd(idx);
      return;
    }

    // Printing +/- stepper
    const pBtn = e.target.closest('button[data-p-action]');
    if (pBtn) {
      const idx = Number(pBtn.dataset.pIdx);
      const delta = pBtn.dataset.pAction === 'inc' ? 1 : -1;
      handlePrintingStepper(idx, delta);
      return;
    }

    // Owned variant actions
    const vBtn = e.target.closest('button[data-v-action]');
    if (vBtn) {
      const action = vBtn.dataset.vAction;
      const idx = Number(vBtn.dataset.vIdx);
      const rowEl = vBtn.closest('.cm-variant-row');
      handleVariantAction(action, idx, rowEl);
    }
  });
}

async function enrichCardIfIncomplete(card) {
  if (!card?.id) return;
  const needsEnrich = !Array.isArray(card.card_sets) || card.card_sets.length === 0 || !card.desc;
  if (!needsEnrich || typeof api.lookupByCodeOrPasscode !== 'function') return;

  const seq = ++enrichSeq;
  try {
    const res = await api.lookupByCodeOrPasscode(String(card.id));
    if (seq !== enrichSeq || !isOpen || !activeCard || String(activeCard.id) !== String(card.id)) return;
    const arr = Array.isArray(res) ? res : Array.isArray(res?.data) ? res.data : [];
    const full = arr.find((c) => String(c.id) === String(card.id)) || arr[0];
    if (full) {
      activeCard = { ...activeCard, ...full };
      renderModalContent();
    }
  } catch {
    // Keep existing card data gracefully if offline
  }
}

function openModal(detail = {}) {
  if (!rootEl || !detail?.card) return;
  activeCard = detail.card;
  preferredContext = {
    setName: detail.preferredSetName || null,
    setCode: detail.preferredSetCode || null,
    rarity: detail.preferredRarity || null,
  };
  const prof = store.getProfile?.();
  if (prof) {
    copyOpts.language = prof.defaultLanguage || copyOpts.language;
    copyOpts.edition = prof.defaultEdition || copyOpts.edition;
    copyOpts.condition = prof.defaultCondition || copyOpts.condition;
  }
  printFilterQuery = '';
  editingVariantIdx = null;
  artZoomed = false;
  isOpen = true;

  document.body.style.overflow = 'hidden';
  renderModalContent({ animateIn: true });

  // Trigger iOS bottom-sheet slide-up / desktop fade-in transition
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      if (isOpen) {
        rootEl?.querySelector('#cm-backdrop')?.classList.add('is-open');
      }
    });
  });

  enrichCardIfIncomplete(activeCard);
}

function closeModal() {
  if (!isOpen) return;
  isOpen = false;
  artZoomed = false;
  editingVariantIdx = null;
  document.body.style.overflow = '';

  const backdrop = rootEl?.querySelector('#cm-backdrop');
  if (backdrop) {
    backdrop.classList.remove('is-open');
    setTimeout(() => {
      if (!isOpen && rootEl) {
        rootEl.innerHTML = '';
        activeCard = null;
      }
    }, 220);
  } else if (rootEl) {
    rootEl.innerHTML = '';
    activeCard = null;
  }
}

function handleGlobalKeydown(e) {
  if (e.key !== 'Escape' || !isOpen) return;
  if (artZoomed) {
    artZoomed = false;
    renderModalContent();
    return;
  }
  closeModal();
}

export function initCardModal(modalRootEl) {
  if (!modalRootEl) return;

  for (const unsub of busUnsubs) {
    try {
      unsub();
    } catch {
      // ignore
    }
  }
  busUnsubs = [];

  rootEl = modalRootEl;
  injectStylesOnce();

  if (!keydownBound) {
    window.addEventListener('keydown', handleGlobalKeydown);
    keydownBound = true;
  }

  busUnsubs.push(
    vaultBus.on(VAULT_EVENTS.OPEN_CARD_MODAL, (detail) => {
      openModal(detail);
    })
  );

  busUnsubs.push(
    vaultBus.on(VAULT_EVENTS.COLLECTION_UPDATED, () => {
      if (isOpen && activeCard) {
        updateDynamicSectionsInPlace();
      }
    })
  );

  busUnsubs.push(
    vaultBus.on(VAULT_EVENTS.FOLDERS_UPDATED, () => {
      if (isOpen && activeCard) {
        updateDynamicSectionsInPlace();
      }
    })
  );
}
