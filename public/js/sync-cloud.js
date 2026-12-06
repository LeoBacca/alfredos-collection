/**
 * Alfredo's Collection — Zero-Dependency Cloud Account & Phone <-> PC Sync Engine
 * Uses Supabase Auth (GoTrue REST) + PostgREST with Row Level Security.
 *
 * - Works 100% natively on GitHub Pages (static HTTPS, zero npm dependencies).
 * - Automatically uploads & merges Alfredo's existing IndexedDB cards on first login (NEVER wipes data!).
 * - Auto-syncs debounced changes on every card/folder update and refreshes on tab focus / online.
 */

import { CLOUD_CONFIG } from './cloud-config.js';
import { VAULT_EVENTS, vaultBus } from './contracts.js';
import { store } from './store.js';

const SESSION_KEY = 'alfredo_ygo_cloud_session_v1';
const CUSTOM_CFG_KEY = 'alfredo_ygo_cloud_cfg_v1';

let session = loadStoredSession();
let pushTimer = null;
let syncInProgress = false;
let initialized = false;

function getEffectiveConfig() {
  let custom = null;
  try {
    const raw = localStorage.getItem(CUSTOM_CFG_KEY);
    if (raw) custom = JSON.parse(raw);
  } catch {
    // Ignore
  }
  const url = String(custom?.supabaseUrl || CLOUD_CONFIG.supabaseUrl || '').trim().replace(/\/+$/, '');
  const anonKey = String(custom?.supabaseAnonKey || CLOUD_CONFIG.supabaseAnonKey || '').trim();
  return { url, anonKey };
}

function loadStoredSession() {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && parsed.access_token && parsed.user?.id) return parsed;
  } catch {
    // Ignore
  }
  return null;
}

function saveSession(next) {
  session = next || null;
  try {
    if (session) {
      localStorage.setItem(SESSION_KEY, JSON.stringify(session));
    } else {
      localStorage.removeItem(SESSION_KEY);
    }
  } catch {
    // Ignore quota errors
  }
  vaultBus.emit(VAULT_EVENTS.CLOUD_AUTH_CHANGED, {
    configured: cloudSync.isConfigured(),
    signedIn: cloudSync.isSignedIn(),
    user: session?.user || null,
  });
}

function emitCloudSyncState(state, message = '') {
  vaultBus.emit(VAULT_EVENTS.SYNC_STATUS, { state, message });
}

async function refreshSessionIfNeeded() {
  const { url, anonKey } = getEffectiveConfig();
  if (!url || !anonKey || !session) return false;

  const nowSec = Math.floor(Date.now() / 1000);
  const exp = Number(session.expires_at || 0);
  if (exp > nowSec + 60) return true;

  if (!session.refresh_token) {
    saveSession(null);
    return false;
  }

  try {
    const res = await fetch(`${url}/auth/v1/token?grant_type=refresh_token`, {
      method: 'POST',
      headers: {
        apikey: anonKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ refresh_token: session.refresh_token }),
    });
    if (!res.ok) {
      saveSession(null);
      return false;
    }
    const data = await res.json();
    if (!data?.access_token) {
      saveSession(null);
      return false;
    }
    saveSession({
      access_token: data.access_token,
      refresh_token: data.refresh_token || session.refresh_token,
      expires_at: data.expires_at || (nowSec + Number(data.expires_in || 3600)),
      user: data.user || session.user,
    });
    return true;
  } catch {
    return false;
  }
}

async function fetchRemoteVault() {
  const { url, anonKey } = getEffectiveConfig();
  const ok = await refreshSessionIfNeeded();
  if (!ok || !session?.user?.id) return { ok: false, payload: null };

  const res = await fetch(
    `${url}/rest/v1/user_vaults?user_id=eq.${encodeURIComponent(session.user.id)}&select=payload,updated_at`,
    {
      method: 'GET',
      headers: {
        apikey: anonKey,
        Authorization: `Bearer ${session.access_token}`,
        Accept: 'application/json',
      },
      cache: 'no-store',
    }
  );

  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`Errore lettura cloud (${res.status}): ${txt.slice(0, 120)}`);
  }

  const rows = await res.json();
  if (!Array.isArray(rows) || rows.length === 0) {
    return { ok: true, payload: null };
  }
  return { ok: true, payload: rows[0]?.payload || null };
}

async function upsertRemoteVault(snapshot) {
  const { url, anonKey } = getEffectiveConfig();
  const ok = await refreshSessionIfNeeded();
  if (!ok || !session?.user?.id) return false;

  const res = await fetch(`${url}/rest/v1/user_vaults?on_conflict=user_id`, {
    method: 'POST',
    headers: {
      apikey: anonKey,
      Authorization: `Bearer ${session.access_token}`,
      'Content-Type': 'application/json',
      Prefer: 'resolution=merge-duplicates,return=minimal',
    },
    body: JSON.stringify({
      user_id: session.user.id,
      payload: snapshot,
      updated_at: new Date().toISOString(),
    }),
  });

  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`Errore salvataggio cloud (${res.status}): ${txt.slice(0, 120)}`);
  }
  return true;
}

function schedulePush(delayMs = 900) {
  if (!cloudSync.isConfigured() || !cloudSync.isSignedIn()) return;
  if (pushTimer) window.clearTimeout(pushTimer);
  pushTimer = window.setTimeout(() => {
    pushTimer = null;
    cloudSync.syncNow({ silent: true });
  }, delayMs);
}

export const cloudSync = {
  init() {
    if (initialized) return;
    initialized = true;

    vaultBus.on(VAULT_EVENTS.COLLECTION_UPDATED, () => schedulePush(900));
    vaultBus.on(VAULT_EVENTS.FOLDERS_UPDATED, () => schedulePush(600));

    window.addEventListener('online', () => {
      if (this.isSignedIn()) this.syncNow({ silent: true });
    });

    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && this.isSignedIn()) {
        this.syncNow({ silent: true });
      }
    });

    if (this.isConfigured() && this.isSignedIn()) {
      this.syncNow({ silent: true });
    }
  },

  isConfigured() {
    const { url, anonKey } = getEffectiveConfig();
    return Boolean(url && anonKey);
  },

  getConfigSummary() {
    const { url, anonKey } = getEffectiveConfig();
    return {
      configured: Boolean(url && anonKey),
      supabaseUrl: url,
      hasCustomConfig: Boolean(localStorage.getItem(CUSTOM_CFG_KEY)),
    };
  },

  saveCustomConfig({ supabaseUrl, supabaseAnonKey }) {
    const url = String(supabaseUrl || '').trim().replace(/\/+$/, '');
    const key = String(supabaseAnonKey || '').trim();
    if (!url || !key) {
      localStorage.removeItem(CUSTOM_CFG_KEY);
    } else {
      localStorage.setItem(CUSTOM_CFG_KEY, JSON.stringify({ supabaseUrl: url, supabaseAnonKey: key }));
    }
    vaultBus.emit(VAULT_EVENTS.CLOUD_AUTH_CHANGED, {
      configured: this.isConfigured(),
      signedIn: this.isSignedIn(),
      user: session?.user || null,
    });
  },

  isSignedIn() {
    return Boolean(session?.access_token && session?.user?.id);
  },

  getUser() {
    return session?.user || null;
  },

  async signUp(email, password) {
    const { url, anonKey } = getEffectiveConfig();
    if (!url || !anonKey) throw new Error('Cloud Sync non ancora configurato.');

    const res = await fetch(`${url}/auth/v1/signup`, {
      method: 'POST',
      headers: {
        apikey: anonKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        email: String(email || '').trim().toLowerCase(),
        password: String(password || ''),
      }),
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data?.msg || data?.error_description || data?.message || 'Registrazione fallita');
    }

    if (data?.access_token && data?.user) {
      const nowSec = Math.floor(Date.now() / 1000);
      saveSession({
        access_token: data.access_token,
        refresh_token: data.refresh_token || '',
        expires_at: data.expires_at || (nowSec + Number(data.expires_in || 3600)),
        user: data.user,
      });
      await this.syncNow({ silent: false });
      return { needsEmailConfirmation: false, user: data.user };
    }

    return { needsEmailConfirmation: true, user: data?.user || null };
  },

  async signIn(email, password) {
    const { url, anonKey } = getEffectiveConfig();
    if (!url || !anonKey) throw new Error('Cloud Sync non ancora configurato.');

    const res = await fetch(`${url}/auth/v1/token?grant_type=password`, {
      method: 'POST',
      headers: {
        apikey: anonKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        email: String(email || '').trim().toLowerCase(),
        password: String(password || ''),
      }),
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data?.access_token) {
      throw new Error(data?.error_description || data?.msg || data?.message || 'Email o password errati');
    }

    const nowSec = Math.floor(Date.now() / 1000);
    saveSession({
      access_token: data.access_token,
      refresh_token: data.refresh_token || '',
      expires_at: data.expires_at || (nowSec + Number(data.expires_in || 3600)),
      user: data.user,
    });

    // Immediately merge existing local cards + remote cloud cards without losing anything!
    const syncRes = await this.syncNow({ silent: false });
    return { user: data.user, syncRes };
  },

  async signOut() {
    const { url, anonKey } = getEffectiveConfig();
    if (url && anonKey && session?.access_token) {
      fetch(`${url}/auth/v1/logout`, {
        method: 'POST',
        headers: {
          apikey: anonKey,
          Authorization: `Bearer ${session.access_token}`,
        },
      }).catch(() => {});
    }
    saveSession(null);
    emitCloudSyncState('synced', 'Salvato su dispositivo');
  },

  async syncNow({ silent = false } = {}) {
    if (!this.isConfigured() || !this.isSignedIn()) {
      return { ok: false, skipped: true };
    }
    if (syncInProgress) return { ok: true, busy: true };

    syncInProgress = true;
    emitCloudSyncState('syncing', 'Sync Cloud...');

    try {
      const { ok, payload } = await fetchRemoteVault();
      if (!ok) {
        emitCloudSyncState('offline', 'Sessione scaduta');
        return { ok: false };
      }

      const { localChanged, shouldPushBack } = await store.mergeCloudSnapshot(payload);
      if (shouldPushBack || !payload) {
        const snapshot = store.getCloudSnapshot();
        await upsertRemoteVault(snapshot);
      }

      emitCloudSyncState('synced', `Cloud Sync · ${session.user.email}`);
      return { ok: true, localChanged, pushed: Boolean(shouldPushBack || !payload) };
    } catch (err) {
      console.warn('[CloudSync] Sync error:', err);
      emitCloudSyncState('offline', 'Offline (Salvato in locale)');
      if (!silent) throw err;
      return { ok: false, error: err?.message || 'Errore sync' };
    } finally {
      syncInProgress = false;
    }
  },
};
