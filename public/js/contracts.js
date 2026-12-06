/**
 * Shared contracts, event bus, Yu-Gi-Oh! domain metadata & helpers
 * Used across all modules in Alfredo's Collection PWA.
 */

export const VAULT_EVENTS = Object.freeze({
  COLLECTION_UPDATED: 'vault:collection-updated',
  SYNC_STATUS: 'vault:sync-status',
  OPEN_CARD_MODAL: 'vault:open-card-modal',
  NAVIGATE: 'vault:navigate',
  TOAST: 'vault:toast',
  OPEN_EXPANSION: 'vault:open-expansion',
  FOLDERS_UPDATED: 'vault:folders-updated',
  START_ONBOARDING: 'vault:start-onboarding',
  CLOUD_AUTH_CHANGED: 'vault:cloud-auth-changed',
});

class VaultEventBus extends EventTarget {
  on(eventName, handler) {
    const wrapped = (e) => handler(e.detail, e);
    this.addEventListener(eventName, wrapped);
    return () => this.removeEventListener(eventName, wrapped);
  }

  emit(eventName, detail = {}) {
    this.dispatchEvent(new CustomEvent(eventName, { detail }));
  }
}

export const vaultBus = new VaultEventBus();

export function showToast(message, type = 'success', durationMs = 2600) {
  vaultBus.emit(VAULT_EVENTS.TOAST, { message, type, durationMs });
}

export function openCardModal(card, options = {}) {
  vaultBus.emit(VAULT_EVENTS.OPEN_CARD_MODAL, {
    card,
    preferredSetName: options.preferredSetName || null,
    preferredSetCode: options.preferredSetCode || null,
    preferredRarity: options.preferredRarity || null,
  });
}

export function navigateTo(tabId, params = {}) {
  vaultBus.emit(VAULT_EVENTS.NAVIGATE, { tabId, params });
}

/**
 * Normalizes physical Yu-Gi-Oh! Set Codes across languages/regions!
 * Example:
 *   "RA01-IT008" -> { raw: "RA01-IT008", prefix: "RA01", region: "IT", number: "008", canonical: "RA01-008" }
 *   "RA01-EN008" -> { raw: "RA01-EN008", prefix: "RA01", region: "EN", number: "008", canonical: "RA01-008" }
 *   "LDD-I001"   -> { raw: "LDD-I001",   prefix: "LDD",  region: "I",  number: "001", canonical: "LDD-001" }
 *   "LOB-001"    -> { raw: "LOB-001",    prefix: "LOB",  region: "",   number: "001", canonical: "LOB-001" }
 */
const LEGACY_IT_PREFIX_MAP = {
  LDD: 'LOB', // La Leggenda del Drago Bianco Occhi Blu (IT) -> LOB
  PMT: 'MRD', // Predoni Metallici (IT) -> MRD
  SDM: 'MRL', // Sovrano della Magia (IT) -> SRL/MRL
  SDF: 'PSV', // Servitore del Faraone (IT) -> PSV
  LDI: 'LON', // Labirinto dell'Incubo (IT) -> LON
  EOT: 'LOD', // Eredità dell'Oscurità (IT) -> LOD
  PGD: 'PGD',
  MFC: 'MFC',
  DCR: 'DCR',
  IOC: 'IOC',
  AST: 'AST',
};

export function normalizeSetCode(rawInput) {
  if (!rawInput || typeof rawInput !== 'string') return null;
  const cleaned = rawInput.trim().toUpperCase().replace(/\s+/g, '');
  const match = cleaned.match(/^([A-Z0-9]{2,6})-([A-Z]{0,3})(\d{1,4}[A-Z]?)$/);
  if (!match) {
    // Also support prefix-only query like "RA01"
    if (/^[A-Z0-9]{3,6}$/.test(cleaned)) {
      const mappedPrefix = LEGACY_IT_PREFIX_MAP[cleaned] || cleaned;
      return {
        raw: cleaned,
        prefix: cleaned,
        mappedPrefix,
        region: '',
        number: '',
        canonical: `${mappedPrefix}`,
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

export function matchSetCodes(codeA, codeB) {
  const normA = normalizeSetCode(codeA);
  const normB = normalizeSetCode(codeB);
  if (!normA || !normB) return false;
  if (normA.isPrefixOnly) {
    return normB.prefix === normA.prefix || normB.mappedPrefix === normA.mappedPrefix;
  }
  if (normB.isPrefixOnly) {
    return normA.prefix === normB.prefix || normA.mappedPrefix === normB.mappedPrefix;
  }
  return (
    normA.canonical === normB.canonical ||
    normA.rawCanonical === normB.rawCanonical
  );
}

export const RARITY_META = [
  { match: 'quarter century', label: 'Quarter Century Secret Rare', short: 'QCSR', css: 'rarity-qcsr', tier: 10 },
  { match: 'starlight', label: 'Starlight Rare', short: 'StR', css: 'rarity-starlight', tier: 10 },
  { match: 'ghost', label: 'Ghost Rare', short: 'GR', css: 'rarity-ghost', tier: 9 },
  { match: 'ultimate', label: 'Ultimate Rare', short: 'UtR', css: 'rarity-ultimate', tier: 8 },
  { match: 'collector', label: "Collector's Rare", short: 'CR', css: 'rarity-collectors', tier: 8 },
  { match: 'prismatic collector', label: "Prismatic Collector's Rare", short: 'PCR', css: 'rarity-collectors', tier: 8 },
  { match: 'prismatic ultimate', label: 'Prismatic Ultimate Rare', short: 'PUR', css: 'rarity-ultimate', tier: 8 },
  { match: 'platinum secret', label: 'Platinum Secret Rare', short: 'PS', css: 'rarity-platinum', tier: 7 },
  { match: 'prismatic secret', label: 'Prismatic Secret Rare', short: 'PScR', css: 'rarity-secret', tier: 7 },
  { match: 'secret', label: 'Secret Rare', short: 'ScR', css: 'rarity-secret', tier: 6 },
  { match: 'gold secret', label: 'Gold Secret Rare', short: 'GScR', css: 'rarity-gold', tier: 6 },
  { match: 'ultra', label: 'Ultra Rare', short: 'UR', css: 'rarity-ultra', tier: 5 },
  { match: 'gold', label: 'Gold Rare', short: 'GUR', css: 'rarity-gold', tier: 5 },
  { match: 'super', label: 'Super Rare', short: 'SR', css: 'rarity-super', tier: 4 },
  { match: 'mosaic', label: 'Mosaic Rare', short: 'MSR', css: 'rarity-rare', tier: 3 },
  { match: 'shatterfoil', label: 'Shatterfoil Rare', short: 'SHR', css: 'rarity-rare', tier: 3 },
  { match: 'starfoil', label: 'Starfoil Rare', short: 'SFR', css: 'rarity-rare', tier: 3 },
  { match: 'rare', label: 'Rare', short: 'R', css: 'rarity-rare', tier: 2 },
  { match: 'short print', label: 'Short Print', short: 'SP', css: 'rarity-common', tier: 1 },
  { match: 'common', label: 'Common', short: 'C', css: 'rarity-common', tier: 1 },
];

export function getRarityInfo(rarityString = '') {
  const lower = String(rarityString || 'Common').toLowerCase();
  for (const item of RARITY_META) {
    if (lower.includes(item.match)) {
      return {
        label: rarityString || item.label,
        short: item.short,
        css: item.css,
        tier: item.tier,
      };
    }
  }
  return {
    label: rarityString || 'Common',
    short: (rarityString || 'C').slice(0, 3).toUpperCase(),
    css: 'rarity-common',
    tier: 1,
  };
}

export const CONDITIONS = [
  { code: 'MT', label: 'Mint (MT)' },
  { code: 'NM', label: 'Near Mint (NM)' },
  { code: 'EX', label: 'Excellent (EX)' },
  { code: 'GD', label: 'Good (GD)' },
  { code: 'LP', label: 'Light Played (LP)' },
  { code: 'PL', label: 'Played (PL)' },
  { code: 'PO', label: 'Poor (PO)' },
];

export const EDITIONS = [
  { code: '1st', label: '1ª Edizione' },
  { code: 'Unl', label: 'Unlimited' },
  { code: 'Lim', label: 'Ed. Limitata' },
];

export const LANGUAGES = [
  { code: 'IT', label: 'Italiano 🇮🇹', flag: '🇮🇹' },
  { code: 'EN', label: 'Inglese 🇬🇧', flag: '🇬🇧' },
  { code: 'JP', label: 'Giapponese 🇯🇵', flag: '🇯🇵' },
  { code: 'DE', label: 'Tedesco 🇩🇪', flag: '🇩🇪' },
  { code: 'FR', label: 'Francese 🇫🇷', flag: '🇫🇷' },
  { code: 'ES', label: 'Spagnolo 🇪🇸', flag: '🇪🇸' },
];

export const ATTRIBUTES_IT = {
  DARK: { label: 'OSCURITÀ', color: '#9b59b6', short: 'OSC' },
  LIGHT: { label: 'LUCE', color: '#f1c40f', short: 'LUC' },
  EARTH: { label: 'TERRA', color: '#d35400', short: 'TER' },
  WATER: { label: 'ACQUA', color: '#2980b9', short: 'ACQ' },
  FIRE: { label: 'FUOCO', color: '#e74c3c', short: 'FUO' },
  WIND: { label: 'VENTO', color: '#27ae60', short: 'VEN' },
  DIVINE: { label: 'DIVINO', color: '#f39c12', short: 'DIV' },
};

export const RACES_MONSTER_IT = [
  { value: 'Aqua', label: 'Acqua' },
  { value: 'Beast', label: 'Bestia' },
  { value: 'Beast-Warrior', label: 'Guerriero-Bestia' },
  { value: 'Creator-God', label: 'Dio Creatore' },
  { value: 'Cyberse', label: 'Cyberso' },
  { value: 'Dinosaur', label: 'Dinosauro' },
  { value: 'Divine-Beast', label: 'Divinità-Bestia' },
  { value: 'Dragon', label: 'Drago' },
  { value: 'Fairy', label: 'Fata' },
  { value: 'Fiend', label: 'Demone' },
  { value: 'Fish', label: 'Pesce' },
  { value: 'Illusion', label: 'Illusione' },
  { value: 'Insect', label: 'Insetto' },
  { value: 'Machine', label: 'Macchina' },
  { value: 'Plant', label: 'Pianta' },
  { value: 'Psychic', label: 'Psichico' },
  { value: 'Pyro', label: 'Pyro' },
  { value: 'Reptile', label: 'Rettile' },
  { value: 'Rock', label: 'Roccia' },
  { value: 'Sea Serpent', label: 'Serpente Marino' },
  { value: 'Spellcaster', label: 'Incantatore' },
  { value: 'Thunder', label: 'Tuono' },
  { value: 'Warrior', label: 'Guerriero' },
  { value: 'Winged Beast', label: 'Bestia Alata' },
  { value: 'Wyrm', label: 'Wyrm' },
  { value: 'Zombie', label: 'Zombie' },
];

export const SPELL_TRAP_RACES_IT = [
  { value: 'Normal', label: 'Normale' },
  { value: 'Quick-Play', label: 'Rapida (Magia)' },
  { value: 'Continuous', label: 'Continua' },
  { value: 'Equip', label: 'Equipaggiamento' },
  { value: 'Field', label: 'Terreno' },
  { value: 'Ritual', label: 'Rituale' },
  { value: 'Counter', label: 'Contro-Trappola' },
];

export const CARD_CATEGORIES = [
  { value: '', label: 'Tutte le categorie' },
  { value: 'monster', label: 'Tutti i Mostri' },
  { value: 'Normal Monster', label: 'Mostro Normale' },
  { value: 'Effect Monster', label: 'Mostro con Effetto' },
  { value: 'Ritual', label: 'Mostro Rituale' },
  { value: 'Fusion', label: 'Mostro Fusione' },
  { value: 'Synchro', label: 'Mostro Synchro' },
  { value: 'XYZ', label: 'Mostro Xyz' },
  { value: 'Pendulum', label: 'Mostro Pendulum' },
  { value: 'Link', label: 'Mostro Link' },
  { value: 'Spell Card', label: 'Carta Magia' },
  { value: 'Trap Card', label: 'Carta Trappola' },
];

export function getCardPriceEur(card, setEntry = null) {
  if (setEntry && setEntry.set_price && Number(setEntry.set_price) > 0) {
    // Note: YGOPRODeck set_price is often USD/mixed, prefer cardmarket_price when set_price is 0
    const cm = Number(card?.card_prices?.[0]?.cardmarket_price || 0);
    if (cm > 0) return cm;
    return Number(setEntry.set_price) || 0;
  }
  const cm = Number(card?.card_prices?.[0]?.cardmarket_price || 0);
  if (cm > 0) return cm;
  const tcg = Number(card?.card_prices?.[0]?.tcgplayer_price || 0);
  return tcg > 0 ? Number((tcg * 0.92).toFixed(2)) : 0;
}

export function formatEur(amount) {
  const num = Number(amount) || 0;
  return new Intl.NumberFormat('it-IT', {
    style: 'currency',
    currency: 'EUR',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(num);
}

let _forceStaticMode = false;

export function isStaticHost() {
  if (_forceStaticMode) return true;
  if (typeof window === 'undefined' || !window.location) return false;
  const h = window.location.hostname.toLowerCase();
  return (
    h.endsWith('.github.io') ||
    h.endsWith('.pages.dev') ||
    h.endsWith('.netlify.app') ||
    h.endsWith('.vercel.app')
  );
}

export function markBackendUnavailable() {
  _forceStaticMode = true;
}

export function getCardImageUrl(cardId, size = 'small', useProxy = true) {
  const cleanId = String(cardId || '').trim();
  if (!cleanId) return '';
  if (useProxy && !isStaticHost()) {
    return `./api/img/${size}/${cleanId}`;
  }
  if (size === 'small') return `https://images.ygoprodeck.com/images/cards_small/${cleanId}.jpg`;
  if (size === 'cropped') return `https://images.ygoprodeck.com/images/cards_cropped/${cleanId}.jpg`;
  return `https://images.ygoprodeck.com/images/cards/${cleanId}.jpg`;
}

export function getDirectCardImageUrl(cardId, size = 'small') {
  return getCardImageUrl(cardId, size, false);
}

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
