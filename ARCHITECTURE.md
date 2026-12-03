# Alfredo's Collection — Architecture & Agent Contracts

## Product Goal
Mobile-first iOS PWA + Desktop Web App ("Millennium Vault" dark collector theme, Italian UI) to track Alfredo's Yu-Gi-Oh! card collection:
1. **iOS Home Screen Web App (PWA)** (`manifest.webmanifest`, `apple-mobile-web-app-capable`, `viewport-fit=cover`, safe-area insets, generated PNG icons, Service Worker).
2. **Expansion Completion Tracker ("Ce l'ho / Non ce l'ho")** — browse all 1,000+ Yu-Gi-Oh! expansions, open any expansion, see completion % & owned value, filter All / Owned ("Ce l'ho") / Missing ("Mancanti") / Duplicates / Rarity, fast 1-tap `+`/`-` binder mode, export missing list for Cardmarket.
3. **Ultra-Detailed Search Bar** — Italian + English card names, card effect text, Set Code (`RA01-IT008`, `LOB-001`, etc.), 8-digit Passcode (`89631139`), plus combinable filters: Collection Status (All/Owned/Missing/Duplicates), Card Category/Frame, Attribute, Monster Race / Spell-Trap Subtype, Level/Rank/Link/Pendulum Scale, ATK/DEF min-max, Archetype, Set, Rarity, Cardmarket Price min-max, Banlist, Sort, and Quick Presets.
4. **Hybrid Camera Card Scanner** — iPhone back camera (`getUserMedia` `environment` + native photo capture fallback) with a 59:86 Yu-Gi-Oh! card alignment overlay, targeted ROI cropping & high-contrast preprocessing for Set Code + 8-digit Passcode + Card Title OCR (`Tesseract.js` via CDN), AND zero-dependency Visual Artwork Perceptual Hash (`dHash` + RGB grid) matching for locked expansions so shiny foil cards still match in `< 20ms`, with continuous `+1` scan drawer!

## Zero External NPM Dependencies
Pure Node.js 22 (`server.mjs`) + native ES Modules in `public/`. Do NOT run `npm install` or add `dependencies` to `package.json`. Browser libraries like `Tesseract.js` may be lazy-loaded via ESM/CDN (`https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.esm.min.js`) with graceful error handling.

## Disjoint File Ownership Across Parallel Neon Agents

### Shared Base (Already committed on `main` by Carbon)
- `package.json`, `.gitignore`, `ARCHITECTURE.md`
- `public/js/contracts.js` — Exports: `VAULT_EVENTS`, `vaultBus`, `showToast`, `openCardModal`, `navigateTo`, `normalizeSetCode`, `matchSetCodes`, `RARITY_META`, `getRarityInfo`, `CONDITIONS`, `EDITIONS`, `LANGUAGES`, `ATTRIBUTES_IT`, `RACES_MONSTER_IT`, `SPELL_TRAP_RACES_IT`, `CARD_CATEGORIES`, `getCardPriceEur`, `formatEur`, `getCardImageUrl`, `getDirectCardImageUrl`, `escapeHtml`.

### Neon Agent 1 (`neon-backend-pwa`)
Owns ONLY:
- `server.mjs`
- `scripts/generate-icons.mjs` (and generated files in `public/icons/`: `icon-180.png`, `icon-192.png`, `icon-512.png`, `favicon.svg`)
- `public/manifest.webmanifest`
- `public/sw.js`
- `public/js/api.js`
- `public/js/store.js`

#### Required Exports for `public/js/api.js`:
```js
export const api = {
  async getSets({ forceRefresh = false } = {}), // -> Array<{ set_name, set_code, num_of_cards, tcg_date, set_image }> sorted newest first
  async getSetCards(setName),                   // -> Array<Card> sorted by set_code number within setName; each Card includes `setEntry` (primary entry for this set) and `setPrints` (all prints in this set!)
  async getArchetypes(),                        // -> Array<string>
  async searchCards(filters = {}),              // -> { data: Array<Card>, total: number }
  async lookupByCodeOrPasscode(query),          // -> Array<Card> matching 8-digit passcode OR normalized set_code (e.g. RA01-IT008) OR exact/fuzzy name
};
```
`searchCards(filters)` filter keys:
`{ q, category, attribute, race, levelMin, levelMax, scale, atkMin, atkMax, defMin, defMax, archetype, setName, rarity, banlist, priceMin, priceMax, ownedFilter, sort, limit = 60, offset = 0 }`.
Note: `ownedFilter` (`'all' | 'owned' | 'missing' | 'duplicates'`) can use `store` directly so filtering works accurately!

#### Required Exports for `public/js/store.js`:
```js
export const store = {
  async init(),
  isReady(),
  getAllEntries(),
  getCardTotalQty(cardId),
  isCardOwned(cardId),
  getSetCardQty(setName, cardId, setCode = null, rarity = null),
  getCardVariants(cardId, setName = null),
  async adjustCard({ card, setEntry = null, quantityDelta = 1, condition = 'NM', edition = '1st', language = 'IT', notes = '' }),
  async setExactQuantity({ card, setEntry = null, quantity, condition = 'NM', edition = '1st', language = 'IT', notes = '' }),
  getSetProgress(setName, setCards = null, mode = 'unique'),
  // returns { ownedUnique, totalUnique, pctUnique, ownedPrints, totalPrints, pctPrints, totalCopies, estimatedValueEur }
  getPortfolioStats(),
  // returns { totalCopies, uniqueCards, totalSetsStarted, estimatedValueEur, byRarity, recentEntries, topValuableEntries }
  exportBackupJSON(),
  async importBackupJSON(jsonString, { merge = true } = {}),
  exportCollectionCSV(),
  async clearCollection(),
};
```
Every mutation in `store` MUST persist to IndexedDB (`alfredo_ygo_vault_v1`), sync asynchronously with `PUT /api/collection` (ignoring network errors when offline and emitting `VAULT_EVENTS.SYNC_STATUS`), and emit `VAULT_EVENTS.COLLECTION_UPDATED`.

### Neon Agent 2 (`neon-expansions-vault`)
Owns ONLY:
- `public/js/views/expansions-view.js`
- `public/js/views/collection-view.js`

#### Required Exports:
- `public/js/views/expansions-view.js`:
  - `export function initExpansionsView(containerEl)`
  - `export function openExpansionByName(setName)` (also listens to `VAULT_EVENTS.OPEN_EXPANSION` `{ setName }`)
- `public/js/views/collection-view.js`:
  - `export function initCollectionView(containerEl)`

### Neon Agent 3 (`neon-advanced-search`)
Owns ONLY:
- `public/js/views/search-view.js`
- `public/js/components/card-modal.js`

#### Required Exports:
- `public/js/views/search-view.js`:
  - `export function initSearchView(containerEl)`
  - `export function runExternalSearch(params = {})`
- `public/js/components/card-modal.js`:
  - `export function initCardModal(modalRootEl)` (listens to `VAULT_EVENTS.OPEN_CARD_MODAL` `{ card, preferredSetName, preferredSetCode, preferredRarity }`)

### Neon Agent 4 (`neon-camera-ui`)
Owns ONLY:
- `public/index.html`
- `public/css/styles.css`
- `public/js/app.js`
- `public/js/views/scanner-view.js`

#### DOM Mount IDs in `public/index.html` & `public/js/app.js`:
- `#view-expansions` (mounted by `initExpansionsView`)
- `#view-search` (mounted by `initSearchView`)
- `#view-scanner` (mounted by `initScannerView`)
- `#view-collection` (mounted by `initCollectionView`)
- `#card-modal-root` (mounted by `initCardModal`)
- `#toast-root` (managed by `app.js` listening to `VAULT_EVENTS.TOAST`)

#### Shared CSS Utility Classes in `public/css/styles.css`:
Provide rich design tokens (`--bg-base`, `--bg-surface`, `--bg-elevated`, `--bg-card`, `--border-subtle`, `--border-gold`, `--gold`, `--gold-bright`, `--emerald`, `--danger`, `--text-primary`, `--text-secondary`, `--text-muted`, `--radius-sm`, `--radius-md`, `--radius-lg`, `--safe-top`, `--safe-bottom`) AND shared component classes so all views look 100% cohesive:
- `.btn`, `.btn-primary`, `.btn-ghost`, `.btn-outline`, `.btn-sm`, `.btn-icon`, `.btn-danger`
- `.pill-group`, `.pill`, `.pill.active`
- `.chip`, `.chip.active`
- `.input`, `.select`, `.search-bar-wrap`
- `.card-grid` (responsive: 2 cols on compact mobile or 3 cols toggle, auto-fill `minmax(168px, 1fr)` on tablet/PC), `.ygo-tile`, `.ygo-tile.is-owned`, `.ygo-tile.is-missing`
- `.qty-stepper`, `.qty-btn`, `.qty-badge`
- `.rarity-badge` + `.rarity-qcsr`, `.rarity-starlight`, `.rarity-ghost`, `.rarity-ultimate`, `.rarity-collectors`, `.rarity-platinum`, `.rarity-secret`, `.rarity-gold`, `.rarity-ultra`, `.rarity-super`, `.rarity-rare`, `.rarity-common`
- `.progress-track`, `.progress-fill`
- `.panel`, `.stat-card`, `.empty-state`, `.skeleton`
- `.modal-backdrop`, `.modal-sheet`

#### Required Exports for `public/js/views/scanner-view.js`:
- `export function initScannerView(containerEl)`
- `export function pauseScanner()`
