/**
 * Alfredo's Collection — App Shell Orchestrator & Router
 * Coordinates PWA Service Worker, store lifecycle, tab navigation,
 * global portfolio HUD, sync status, and toast notifications.
 */

import {
  VAULT_EVENTS,
  vaultBus,
  showToast,
  formatEur,
  escapeHtml,
} from './contracts.js';
import { store } from './store.js';
import { cloudSync } from './sync-cloud.js';
import { initCardModal } from './components/card-modal.js';
import { initOnboardingModal, openOnboardingModal } from './components/onboarding-modal.js';
import { initExpansionsView, openExpansionByName } from './views/expansions-view.js';
import { initSearchView, runExternalSearch } from './views/search-view.js';
import { initScannerView, pauseScanner } from './views/scanner-view.js';
import { initCollectionView } from './views/collection-view.js';

const VALID_TABS = new Set(['expansions', 'search', 'scanner', 'collection']);

let currentTab = 'expansions';
let viewsMounted = false;

/**
 * Registers the PWA Service Worker safely without blocking startup.
 */
function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  const register = () => {
    navigator.serviceWorker.register('./sw.js').catch((err) => {
      console.warn('[PWA] Service Worker registration skipped:', err?.message || err);
    });
  };
  if (document.readyState === 'complete') {
    register();
  } else {
    window.addEventListener('load', register, { once: true });
  }
}

/**
 * Renders animated toast notifications inside #toast-root.
 */
function setupToastSystem() {
  const toastRoot = document.getElementById('toast-root');
  if (!toastRoot) return;

  vaultBus.on(VAULT_EVENTS.TOAST, (detail = {}) => {
    const message = String(detail.message || '').trim();
    if (!message) return;

    const type = ['success', 'error', 'warning', 'info'].includes(detail.type)
      ? detail.type
      : 'success';
    const durationMs = Math.max(1200, Number(detail.durationMs) || 2600);

    // Keep toast stack clean on small mobile screens
    while (toastRoot.children.length >= 3) {
      toastRoot.firstElementChild?.remove();
    }

    const toastEl = document.createElement('div');
    toastEl.className = `toast toast-${type}`;
    toastEl.setAttribute('role', type === 'error' ? 'alert' : 'status');
    toastEl.innerHTML = `
      <span class="toast-dot" aria-hidden="true"></span>
      <span>${escapeHtml(message)}</span>
    `;

    const dismiss = () => {
      if (!toastEl.isConnected) return;
      toastEl.classList.add('toast-leaving');
      window.setTimeout(() => toastEl.remove(), 220);
    };

    toastEl.addEventListener('click', dismiss);
    toastRoot.appendChild(toastEl);
    window.setTimeout(dismiss, durationMs);
  });
}

/**
 * Updates live collection KPIs in both the desktop sidebar and mobile top bar.
 */
function updateGlobalPortfolioStats() {
  if (!store?.getPortfolioStats) return;
  let stats;
  try {
    stats = store.getPortfolioStats();
  } catch (err) {
    console.warn('[Vault] Failed to compute portfolio stats:', err);
    return;
  }

  const totalCopies = Number(stats?.totalCopies || 0);
  const uniqueCards = Number(stats?.uniqueCards || 0);
  const totalSetsStarted = Number(stats?.totalSetsStarted || 0);
  const foldersCount = Math.max(totalSetsStarted, (store.getFolders?.() || []).length);
  const estimatedValueEur = Number(stats?.estimatedValueEur || 0);
  const formattedVal = formatEur(estimatedValueEur);
  const formattedCopies = totalCopies.toLocaleString('it-IT');
  const formattedUnique = uniqueCards.toLocaleString('it-IT');

  const elSidebarCards = document.getElementById('sidebar-stat-cards');
  const elSidebarUnique = document.getElementById('sidebar-stat-unique');
  const elSidebarValue = document.getElementById('sidebar-stat-value');
  const elSidebarSets = document.getElementById('sidebar-stat-sets');

  const elMobileCards = document.getElementById('mobile-stat-cards');
  const elMobileValue = document.getElementById('mobile-stat-value');

  if (elSidebarCards) elSidebarCards.textContent = formattedCopies;
  if (elSidebarUnique) {
    elSidebarUnique.textContent = `${formattedUnique} ${uniqueCards === 1 ? 'unica' : 'uniche'}`;
  }
  if (elSidebarValue) elSidebarValue.textContent = formattedVal;
  if (elSidebarSets) {
    elSidebarSets.textContent = `${foldersCount} ${foldersCount === 1 ? 'cartella' : 'cartelle'}`;
  }

  if (elMobileCards) elMobileCards.textContent = formattedCopies;
  if (elMobileValue) elMobileValue.textContent = formattedVal;
}

/**
 * Updates sync status indicators in desktop sidebar and mobile top bar.
 */
function applySyncStatus(rawStatus) {
  let state = 'synced';
  let label = 'Sincronizzato';

  const statusValue = typeof rawStatus === 'string'
    ? rawStatus
    : (rawStatus?.status || rawStatus?.state || 'synced');

  switch (String(statusValue).toLowerCase()) {
    case 'syncing':
    case 'saving':
    case 'loading':
      state = 'syncing';
      label = rawStatus?.message || 'Salvataggio...';
      break;
    case 'offline':
    case 'local':
      state = 'offline';
      label = rawStatus?.message || 'Offline (Locale)';
      break;
    case 'error':
      state = 'error';
      label = rawStatus?.message || 'Errore sync (Salvato in locale)';
      break;
    default:
      state = navigator.onLine ? 'synced' : 'offline';
      label = navigator.onLine
        ? (rawStatus?.message || 'Sincronizzato')
        : 'Offline (Locale)';
      break;
  }

  const targets = [
    document.getElementById('sidebar-sync-status'),
    document.getElementById('mobile-sync-status'),
  ];

  for (const el of targets) {
    if (!el) continue;
    el.dataset.state = state;
    el.title = label;
    const labelEl = el.querySelector('.sync-label');
    if (labelEl) labelEl.textContent = label;
  }
}

/**
 * Parses a tab ID from window.location.hash (e.g. "#scanner" -> "scanner").
 */
function parseTabFromHash() {
  const raw = window.location.hash.replace(/^#\/?/, '').split('?')[0].trim().toLowerCase();
  return VALID_TABS.has(raw) ? raw : 'expansions';
}

/**
 * Switches the active view tab, pauses camera when leaving scanner,
 * updates nav highlights & URL hash, and forwards tab params.
 */
function switchTab(tabId, params = {}, options = {}) {
  const { updateHash = true, triggerParams = true } = options;
  const targetTab = VALID_TABS.has(tabId) ? tabId : 'expansions';
  const previousTab = currentTab;

  // Always release the iPhone/PC camera immediately when navigating away from scanner
  if (previousTab === 'scanner' && targetTab !== 'scanner') {
    try {
      pauseScanner();
    } catch (err) {
      console.warn('[Scanner] pauseScanner error:', err);
    }
  }

  currentTab = targetTab;

  // Toggle view sections
  for (const id of VALID_TABS) {
    const section = document.getElementById(`view-${id}`);
    if (!section) continue;
    const isActive = id === targetTab;
    section.hidden = !isActive;
    section.classList.toggle('active', isActive);
  }

  // Toggle nav active state (desktop sidebar + mobile bottom tabbar)
  document.querySelectorAll('[data-nav-tab]').forEach((btn) => {
    const isActive = btn.dataset.navTab === targetTab;
    btn.classList.toggle('active', isActive);
    if (isActive) {
      btn.setAttribute('aria-current', 'page');
    } else {
      btn.removeAttribute('aria-current');
    }
  });

  // Sync URL hash cleanly
  if (updateHash) {
    const expectedHash = `#${targetTab}`;
    if (window.location.hash !== expectedHash) {
      try {
        window.history.replaceState(null, '', expectedHash);
      } catch {
        window.location.hash = expectedHash;
      }
    }
  }

  // Scroll smoothly to top when switching tabs
  if (previousTab !== targetTab) {
    window.scrollTo({ top: 0, behavior: 'instant' });
  }

  // Forward deep-link params to target view
  if (triggerParams && viewsMounted && params && typeof params === 'object') {
    if (targetTab === 'search' && Object.keys(params).length > 0) {
      try {
        runExternalSearch(params);
      } catch (err) {
        console.error('[Router] runExternalSearch failed:', err);
      }
    } else if (targetTab === 'expansions' && params.setName) {
      try {
        openExpansionByName(params.setName);
      } catch (err) {
        console.error('[Router] openExpansionByName failed:', err);
      }
    }
  }
}

/**
 * Wires navigation click handlers, hashchange, event bus routing, and lifecycle hooks.
 */
function setupNavigation() {
  document.querySelectorAll('[data-nav-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tabId = btn.dataset.navTab;
      if (tabId) {
        switchTab(tabId, {}, { updateHash: true });
      }
    });
  });

  window.addEventListener('hashchange', () => {
    const hashTab = parseTabFromHash();
    if (hashTab !== currentTab) {
      switchTab(hashTab, {}, { updateHash: false });
    }
  });

  vaultBus.on(VAULT_EVENTS.NAVIGATE, (detail = {}) => {
    const { tabId, params = {} } = detail;
    if (tabId) {
      switchTab(tabId, params, { updateHash: true, triggerParams: true });
    }
  });

  // If another module emits OPEN_EXPANSION directly, ensure the expansions tab is visible
  // without double-calling openExpansionByName (expansions-view listens to OPEN_EXPANSION too)
  vaultBus.on(VAULT_EVENTS.OPEN_EXPANSION, () => {
    if (currentTab !== 'expansions') {
      switchTab('expansions', {}, { updateHash: true, triggerParams: false });
    }
  });

  // Stop camera immediately if user switches apps or locks iPhone screen
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && currentTab === 'scanner') {
      try {
        pauseScanner();
      } catch (err) {
        console.warn('[Scanner] pauseScanner on visibilitychange failed:', err);
      }
    }
  });

  window.addEventListener('pagehide', () => {
    try {
      pauseScanner();
    } catch {
      // Ignore cleanup errors on page unload
    }
  });

  window.addEventListener('online', () => applySyncStatus({ status: 'synced' }));
  window.addEventListener('offline', () => applySyncStatus({ status: 'offline' }));
}

/**
 * Bootstraps the application.
 */
async function bootstrap() {
  registerServiceWorker();
  setupToastSystem();
  setupNavigation();

  vaultBus.on(VAULT_EVENTS.COLLECTION_UPDATED, updateGlobalPortfolioStats);
  vaultBus.on(VAULT_EVENTS.FOLDERS_UPDATED, updateGlobalPortfolioStats);
  vaultBus.on(VAULT_EVENTS.CLOUD_AUTH_CHANGED, (detail = {}) => {
    updateGlobalPortfolioStats();
    if (detail?.signedIn) {
      applySyncStatus({
        status: navigator.onLine ? 'synced' : 'offline',
        message: navigator.onLine
          ? `Cloud Sync · ${detail.user?.email || 'Attivo'}`
          : 'Offline (Locale)',
      });
    } else {
      applySyncStatus({
        status: navigator.onLine ? 'synced' : 'offline',
        message: navigator.onLine ? 'Salvato su dispositivo' : 'Offline (Locale)',
      });
    }
  });
  vaultBus.on(VAULT_EVENTS.SYNC_STATUS, applySyncStatus);

  applySyncStatus({ status: navigator.onLine ? 'syncing' : 'offline', message: 'Avvio Vault...' });

  try {
    await store.init();
    applySyncStatus({ status: navigator.onLine ? 'synced' : 'offline' });
  } catch (err) {
    console.error('[Vault] store.init() failed:', err);
    applySyncStatus({ status: 'error', message: 'Errore inizializzazione archivio' });
    showToast('Errore nel caricamento collezione locale', 'error', 4000);
  }

  try {
    cloudSync.init();
  } catch (err) {
    console.warn('[CloudSync] init warning:', err);
  }

  // Mount global modals & all 4 views safely
  const mountSteps = [
    ['card-modal', () => initCardModal(document.getElementById('card-modal-root'))],
    ['onboarding-modal', () => initOnboardingModal(document.getElementById('onboarding-modal-root'))],
    ['expansions', () => initExpansionsView(document.getElementById('view-expansions'))],
    ['search', () => initSearchView(document.getElementById('view-search'))],
    ['scanner', () => initScannerView(document.getElementById('view-scanner'))],
    ['collection', () => initCollectionView(document.getElementById('view-collection'))],
  ];

  for (const [name, mountFn] of mountSteps) {
    try {
      await mountFn();
    } catch (err) {
      console.error(`[App] Failed to initialize ${name}:`, err);
    }
  }

  viewsMounted = true;
  updateGlobalPortfolioStats();

  // Activate initial route from URL hash (defaults to expansions)
  const initialTab = parseTabFromHash();
  switchTab(initialTab, {}, { updateHash: true, triggerParams: false });

  // Open Alfredo's setup interview on first launch WITHOUT ever wiping existing local cards
  if (!store.isOnboardingDone()) {
    try {
      openOnboardingModal({ mode: 'interview', startStep: 1 });
    } catch (err) {
      console.error('[App] Failed to open onboarding modal:', err);
    }
  }
}

bootstrap();
