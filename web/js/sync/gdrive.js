import { db, saveAttachment, readAttachment, deleteAttachment, listAttachments } from '../db/client.js';
import { saveAttachmentToLocalDir, readAttachmentFromLocalDir } from '../db/local-file.js';
import { GOOGLE_DRIVE_SCOPE, getGoogleClientId, getAuthRelayUrl } from '../config.js';
import { formatDriveApiError, formatGisError } from './gdrive-errors.js';

const DRIVE_DB_FILENAME = 'aruslog.sqlite';
const DRIVE_FILES_API = 'https://www.googleapis.com/drive/v3/files';
const DRIVE_UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3/files';

const STORAGE_KEY_SNAPSHOT_TIME = 'aruslog_drive_snapshot_time';
const STORAGE_KEY_MODIFIED_TIME_LEGACY = 'aruslog_drive_modified_time';
const STORAGE_KEY_FILE_ID = 'aruslog_drive_file_id';
const STORAGE_KEY_DIRTY = 'aruslog_drive_dirty';
const STORAGE_KEY_APPLIED_DELTAS = 'aruslog_applied_deltas';
const STORAGE_KEY_PENDING_DELTAS = 'aruslog_pending_deltas';
const STORAGE_KEY_USER_PROFILE = 'aruslog_google_profile';
const STORAGE_KEY_ATTACHMENT_CACHE = 'aruslog_attachment_cache_v1';
const SESSION_KEY_TOKEN = 'aruslog_drive_access_token';
const SESSION_KEY_EXPIRES_AT = 'aruslog_drive_token_expires_at';

const COMPACT_THRESHOLD = 50;
// Short: only batches a burst of writes (e.g. a multi-row save) into one delta upload.
const AUTO_SAVE_DEBOUNCE_MS = 150;
const TOKEN_REFRESH_BUFFER_MS = 15000;
const ATTACHMENT_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const ATTACHMENT_CACHE_MAX_ITEMS = 30;
const FULL_SNAPSHOT_DELETE_RE = /DELETE\s+FROM\s+TRANSAKSI/i;

let accessToken = null;
let tokenExpiresAt = 0;
let refreshTimer = null;
let silentRefreshPromise = null;

function clearRefreshTimer() {
  if (refreshTimer) {
    clearTimeout(refreshTimer);
    refreshTimer = null;
  }
}

function scheduleSilentRefresh(expiresAt) {
  clearRefreshTimer();
  if (!getAuthRelayUrl() || !expiresAt) return;
  const delayMs = Math.max(5000, expiresAt - Date.now() - 60000);
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    trySilentRefresh({ syncAfter: false }).catch(() => {});
  }, delayMs);
}

function loadSessionToken() {
  try {
    const savedToken = sessionStorage.getItem(SESSION_KEY_TOKEN);
    const savedExpiresAt = Number(sessionStorage.getItem(SESSION_KEY_EXPIRES_AT));
    if (savedToken && Number.isFinite(savedExpiresAt) && Date.now() < savedExpiresAt - TOKEN_REFRESH_BUFFER_MS) {
      accessToken = savedToken;
      tokenExpiresAt = savedExpiresAt;
    } else if (savedToken || savedExpiresAt) {
      sessionStorage.removeItem(SESSION_KEY_TOKEN);
      sessionStorage.removeItem(SESSION_KEY_EXPIRES_AT);
    }
  } catch {
    // Ignore sessionStorage errors in restricted environments
  }
}

function saveSessionToken(token, expiresAt) {
  accessToken = token;
  tokenExpiresAt = expiresAt;
  scheduleSilentRefresh(expiresAt);
  try {
    sessionStorage.setItem(SESSION_KEY_TOKEN, token);
    sessionStorage.setItem(SESSION_KEY_EXPIRES_AT, String(expiresAt));
  } catch {
    // Ignore sessionStorage errors in restricted environments
  }
}

function clearSessionToken() {
  clearRefreshTimer();
  accessToken = null;
  tokenExpiresAt = 0;
  try {
    sessionStorage.removeItem(SESSION_KEY_TOKEN);
    sessionStorage.removeItem(SESSION_KEY_EXPIRES_AT);
  } catch {
    // Ignore sessionStorage errors in restricted environments
  }
}

loadSessionToken();
let isPulling = false;
let autoSaveUnsubscribe = null;
let autoSaveTimer = null;
let autoSaveListenersBound = false;
let syncQueue = Promise.resolve();

function runSerializedSync(task) {
  const next = syncQueue.then(task, task);
  syncQueue = next.catch(() => {});
  return next;
}

function getStorageItem(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function setStorageItem(key, value) {
  try {
    localStorage.setItem(key, String(value));
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}

function removeStorageItem(key) {
  try {
    localStorage.removeItem(key);
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}

function getSnapshotTime() {
  return getStorageItem(STORAGE_KEY_SNAPSHOT_TIME) || getStorageItem(STORAGE_KEY_MODIFIED_TIME_LEGACY);
}

function setSnapshotTime(modifiedTime) {
  setStorageItem(STORAGE_KEY_SNAPSHOT_TIME, modifiedTime);
  removeStorageItem(STORAGE_KEY_MODIFIED_TIME_LEGACY);
}

// Which deltas this database already contains is stored inside it (SYNC_APPLIED), so every
// snapshot and backup carries it. Writes to it are bookkeeping, not user changes:
// enableAutoSave() keeps them out of the outgoing delta queue.
async function getAppliedDeltas() {
  const rows = await db.queryAll('SELECT delta_id FROM SYNC_APPLIED');
  return new Set(rows.map((r) => String(r.delta_id)));
}

const MARK_APPLIED_SQL = 'INSERT OR IGNORE INTO SYNC_APPLIED (delta_id) VALUES (?)';

async function markDeltasApplied(ids) {
  if (ids.length === 0) return;
  await db.transaction(ids.map((id) => ({ sql: MARK_APPLIED_SQL, bind: [String(id)] })));
}

function isBookkeepingOnly(event) {
  const ops = Array.isArray(event?.ops) ? event.ops : [];
  return ops.length > 0 && ops.every((op) => /\bSYNC_APPLIED\b/.test(op?.sql || ''));
}

/** Pre-SYNC_APPLIED bookkeeping (localStorage); read once to migrate an existing device. */
function getLegacyAppliedDeltas() {
  try {
    const parsed = JSON.parse(getStorageItem(STORAGE_KEY_APPLIED_DELTAS) || '[]');
    return new Set(Array.isArray(parsed) ? parsed.map(String) : []);
  } catch {
    return new Set();
  }
}

function getPendingDeltas() {
  const raw = getStorageItem(STORAGE_KEY_PENDING_DELTAS);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function setPendingDeltas(ops) {
  if (!Array.isArray(ops) || ops.length === 0) {
    removeStorageItem(STORAGE_KEY_PENDING_DELTAS);
    return;
  }
  setStorageItem(STORAGE_KEY_PENDING_DELTAS, JSON.stringify(ops));
}

function clearPendingDeltas() {
  removeStorageItem(STORAGE_KEY_PENDING_DELTAS);
}

function appendOpsToPending(batchOps) {
  if (!Array.isArray(batchOps) || batchOps.length === 0) return;
  const pending = getPendingDeltas();
  const offset = pending.length;

  for (const op of batchOps) {
    if (!op || typeof op.sql !== 'string') continue;
    const normalized = {
      sql: op.sql,
      bind: Array.isArray(op.bind) ? op.bind : []
    };
    if (Number.isInteger(op.relasiRefIndex) && Number.isInteger(op.relasiParamIndex)) {
      normalized.relasiRefIndex = op.relasiRefIndex + offset;
      normalized.relasiParamIndex = op.relasiParamIndex;
    }
    pending.push(normalized);
  }

  setPendingDeltas(pending);
}

function formatUtcCompactTimestamp(date = new Date()) {
  const pad2 = (n) => String(n).padStart(2, '0');
  const pad3 = (n) => String(n).padStart(3, '0');
  return (
    `${date.getUTCFullYear()}` +
    `${pad2(date.getUTCMonth() + 1)}` +
    `${pad2(date.getUTCDate())}T` +
    `${pad2(date.getUTCHours())}` +
    `${pad2(date.getUTCMinutes())}` +
    `${pad2(date.getUTCSeconds())}` +
    `${pad3(date.getUTCMilliseconds())}Z`
  );
}

function randomHex4() {
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const arr = new Uint16Array(1);
    crypto.getRandomValues(arr);
    return arr[0].toString(16).padStart(4, '0');
  }
  return Math.floor(Math.random() * 0x10000)
    .toString(16)
    .padStart(4, '0');
}

function extractDeltaIdFromName(name) {
  if (typeof name !== 'string') return null;
  const match = /^delta_(.+)\.json$/.exec(name);
  return match ? match[1] : null;
}

const EXPLICIT_ID_INSERT_RE = /^\s*INSERT\s+INTO\s+\w+\s*\(\s*id\s*,/i;

/**
 * Make remote ops safe to replay twice (a delta can reappear if a compaction failed to
 * delete it): explicit-id inserts become INSERT OR IGNORE, and relative references to
 * them are resolved to the explicit id up front, since an ignored insert reports no rowid.
 * Mirrors replayDeltas() in mcp-server/src/tools/sqlite.ts.
 */
function toIdempotentOps(ops) {
  return ops.map((op) => {
    const next = { ...op, bind: Array.isArray(op.bind) ? [...op.bind] : [] };
    const ref = Number.isInteger(op.relasiRefIndex) ? ops[op.relasiRefIndex] : null;
    if (ref && EXPLICIT_ID_INSERT_RE.test(ref.sql) && Number.isInteger(op.relasiParamIndex)) {
      next.bind[op.relasiParamIndex] = ref.bind[0];
      delete next.relasiRefIndex;
      delete next.relasiParamIndex;
    }
    if (EXPLICIT_ID_INSERT_RE.test(op.sql)) {
      next.sql = op.sql.replace(/^\s*INSERT\s+INTO/i, 'INSERT OR IGNORE INTO');
    }
    return next;
  });
}

function isValidDeltaPayload(delta) {
  if (!delta || !Array.isArray(delta.ops)) {
    return false;
  }
  return delta.ops.every((op) => op && typeof op.sql === 'string' && Array.isArray(op.bind));
}

function isOnline() {
  return typeof navigator === 'undefined' || navigator.onLine !== false;
}

function updateStatus(text, variant = 'secondary') {
  if (typeof window !== 'undefined') {
    window.ArusLogApp?.setDriveStatus?.(text, variant);
  }
}

function buildMultipartBody({ fileId = null, name, mimeType, blobOrBytes }) {
  const randomSuffix =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now()}_${Math.random().toString(36).slice(2)}`;
  const boundary = `aruslog_${randomSuffix}`;
  const metadata = fileId ? { name, mimeType } : { name, mimeType, parents: ['appDataFolder'] };
  // Tell the (stateless, maybe self-hosted) MCP server where this PWA lives, for upload links.
  if (name === DRIVE_DB_FILENAME && typeof location !== 'undefined' && /^https?:$/.test(location.protocol)) {
    metadata.appProperties = { appUrl: `${location.origin}${location.pathname.replace(/[^/]*$/, '')}`.replace(/\/+$/, '') };
  }

  const headerPart =
    `--${boundary}\r\n` +
    'Content-Type: application/json; charset=UTF-8\r\n\r\n' +
    `${JSON.stringify(metadata)}\r\n` +
    `--${boundary}\r\n` +
    `Content-Type: ${mimeType}\r\n\r\n`;
  const footerPart = `\r\n--${boundary}--`;

  const payload = blobOrBytes instanceof Blob ? blobOrBytes : new Blob([blobOrBytes], { type: mimeType });

  const body = new Blob([headerPart, payload, footerPart], {
    type: `multipart/related; boundary=${boundary}`
  });

  return { boundary, body };
}

/**
 * Why the MCP server (relay) can or cannot renew the Google session, so the UI can say
 * exactly what is wrong instead of silently falling back to the Google popup.
 * ok | no_session (sign in once via the relay) | outdated (old deploy, 404) |
 * server_config (OAuth secrets missing, 500) | unreachable (network/CORS/Access)
 */
let relayStatus = null;
const RELAY_STATUS_LABEL = {
  ok: 'Terhubung ✓ (sesi diperbarui otomatis)',
  no_session: 'Perlu masuk Google sekali melalui MCP Server',
  outdated: 'Rute /web-auth tidak ditemukan di URL ini (URL salah atau mcp-server perlu deploy ulang).',
  server_config: 'Secret OAuth (GOOGLE_CLIENT_ID/SECRET) belum diatur di MCP Server.',
  unreachable: 'MCP Server tidak dapat dijangkau (jaringan, CORS, atau Cloudflare Access).'
};

export function getRelayStatus() {
  return relayStatus;
}

export function describeRelayStatus(code = relayStatus) {
  return RELAY_STATUS_LABEL[code] || '';
}

function setRelayStatus(code) {
  relayStatus = code;
  window.dispatchEvent(new CustomEvent('relay-status', { detail: code }));
}

function relayStatusFromHttp(status) {
  if (status === 404) return 'outdated';
  if (status >= 500) return 'server_config';
  if (status === 401 || status === 400) return 'no_session';
  return 'unreachable';
}

/** Checks the relay refresh route without needing a session (401 = route works). */
export async function probeRelay(relayUrl = getAuthRelayUrl()) {
  if (!relayUrl) return null;
  try {
    const res = await fetch(`${relayUrl}/web-auth/refresh`, { method: 'POST', credentials: 'include' });
    if (res.ok) {
      const data = await res.json().catch(() => null);
      if (data?.access_token) {
        saveSessionToken(data.access_token, Date.now() + (Number(data.expires_in) || 3600) * 1000);
        setRelayStatus('ok');
        return 'ok';
      }
    }
    const code = res.ok ? 'no_session' : relayStatusFromHttp(res.status);
    setRelayStatus(code);
    return code;
  } catch {
    setRelayStatus('unreachable');
    return 'unreachable';
  }
}

export async function trySilentRefresh({ syncAfter = true } = {}) {
  if (isSignedIn()) {
    scheduleSilentRefresh(tokenExpiresAt);
    if (syncAfter && isOnline()) syncNow().catch(() => {});
    return true;
  }
  const relayUrl = getAuthRelayUrl();
  if (!relayUrl || !getUserProfile()) {
    return false;
  }
  if (silentRefreshPromise) {
    return silentRefreshPromise;
  }

  silentRefreshPromise = (async () => {
    try {
      const res = await fetch(`${relayUrl}/web-auth/refresh`, {
        method: 'POST',
        credentials: 'include'
      });
      if (!res.ok) {
        setRelayStatus(relayStatusFromHttp(res.status));
        return false;
      }
      const data = await res.json().catch(() => null);
      if (!data?.access_token) {
        setRelayStatus('no_session');
        return false;
      }
      const expiresInSec = Number(data.expires_in) || 3600;
      saveSessionToken(data.access_token, Date.now() + expiresInSec * 1000);
      setRelayStatus('ok');
      updateStatus('Saved to Drive ✓', 'success');

      if (syncAfter && isOnline()) {
        await syncNow().catch(() => {});
      }
      return true;
    } catch {
      setRelayStatus('unreachable');
      return false;
    } finally {
      silentRefreshPromise = null;
    }
  })();

  return silentRefreshPromise;
}

async function authFetch(url, options = {}) {
  if (!isSignedIn()) {
    const refreshed = await trySilentRefresh({ syncAfter: false });
    if (!refreshed) {
      throw new Error('Belum masuk ke Google Drive.');
    }
  }

  const doFetch = () => {
    const headers = new Headers(options.headers || {});
    headers.set('Authorization', `Bearer ${accessToken}`);
    return fetch(url, {
      ...options,
      headers
    });
  };

  let response;
  try {
    response = await doFetch();
  } catch (err) {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      throw new Error('Tidak ada koneksi internet untuk menghubungi Google Drive.');
    }
    throw new Error(`Gagal menghubungi Google Drive: ${err?.message || 'kesalahan jaringan'}`);
  }

  if (response.status === 401) {
    clearSessionToken();
    const refreshed = await trySilentRefresh({ syncAfter: false });
    if (refreshed) {
      response = await doFetch();
    }
    if (response.status === 401) {
      clearSessionToken();
      updateStatus('Local Mode', 'secondary');
    }
  }

  if (!response.ok) {
    let rawText = '';
    try {
      rawText = await response.text();
    } catch {
      rawText = '';
    }
    throw new Error(formatDriveApiError(response.status, rawText));
  }

  return response;
}

async function deleteDriveFile(fileId) {
  await authFetch(`${DRIVE_FILES_API}/${encodeURIComponent(fileId)}`, {
    method: 'DELETE'
  });
}

/**
 * Check whether a Google OAuth Client ID is configured.
 * @returns {boolean}
 */
export function isConfigured() {
  return Boolean(getGoogleClientId());
}

/**
 * Check whether a valid, non-expired Google OAuth access token is present in memory.
 * @returns {boolean}
 */
export function isSignedIn() {
  return Boolean(accessToken) && Date.now() < tokenExpiresAt - TOKEN_REFRESH_BUFFER_MS;
}

export function getUserProfile() {
  const raw = getStorageItem(STORAGE_KEY_USER_PROFILE);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function fetchUserProfile() {
  if (!accessToken) return null;
  try {
    const res = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
      headers: { Authorization: `Bearer ${accessToken}` }
    });
    if (!res.ok) return null;
    const data = await res.json();
    const profile = {
      name: data?.name || '',
      email: data?.email || '',
      picture: data?.picture || ''
    };
    setStorageItem(STORAGE_KEY_USER_PROFILE, JSON.stringify(profile));
    return profile;
  } catch {
    return null;
  }
}

/**
 * Initiate Google Identity Services OAuth2 token flow and optionally pull Drive SSOT.
 * @param {{ prompt?: string, skipPull?: boolean }} [options]
 * @returns {Promise<object>}
 */
export function signIn({ prompt = '', skipPull = false } = {}) {
  const clientId = getGoogleClientId();
  if (!clientId) {
    return Promise.reject(new Error('Google Client ID belum dikonfigurasi.'));
  }

  const oauth2 = typeof google !== 'undefined' ? google?.accounts?.oauth2 : null;
  const relayUrl = getAuthRelayUrl();

  if (relayUrl && oauth2?.initCodeClient) {
    return new Promise((resolve, reject) => {
      const codeClient = oauth2.initCodeClient({
        client_id: clientId,
        scope: GOOGLE_DRIVE_SCOPE,
        ux_mode: 'popup',
        // Google returns a refresh token only on a consent screen; without it the server
        // can't set its renewal cookie and the 1-hour re-login comes back.
        prompt: 'consent',
        hint: prompt !== 'select_account' ? getUserProfile()?.email : undefined,
        callback: async (response) => {
          if (!response || response.error || !response.code) {
            const message =
              response?.error_description || response?.error || 'Gagal mendapatkan kode otorisasi Google Drive.';
            reject(new Error(message));
            return;
          }

          try {
            const exchangeRes = await fetch(`${relayUrl}/web-auth/exchange`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              credentials: 'include',
              body: JSON.stringify({ code: response.code })
            });
            const data = await exchangeRes.json();
            if (!exchangeRes.ok || !data?.access_token) {
              throw new Error(data?.error_description || data?.error || 'Gagal menukar token Google Drive.');
            }

            const expiresInSec = Number(data.expires_in) || 3600;
            saveSessionToken(data.access_token, Date.now() + expiresInSec * 1000);
            setRelayStatus(data.has_refresh_token === false ? 'no_session' : 'ok');
            updateStatus('Syncing...', 'info');
            await fetchUserProfile();

            if (skipPull) {
              const remoteFile = await findFile(DRIVE_DB_FILENAME);
              resolve({ signedIn: true, remoteFile });
              return;
            }
            const syncResult = await syncNow();
            resolve(syncResult);
          } catch (err) {
            updateStatus('Error', 'danger');
            reject(err);
          }
        },
        error_callback: (err) => {
          reject(new Error(formatGisError(err)));
        }
      });

      codeClient.requestCode();
    });
  }

  if (!oauth2?.initTokenClient) {
    return Promise.reject(new Error('Google Identity Services belum dimuat.'));
  }

  return new Promise((resolve, reject) => {
    const tokenClient = oauth2.initTokenClient({
      client_id: clientId,
      scope: GOOGLE_DRIVE_SCOPE,
      callback: async (response) => {
        if (!response || response.error || !response.access_token) {
          const message =
            response?.error_description || response?.error || 'Gagal mendapatkan token akses Google Drive.';
          reject(new Error(message));
          return;
        }

        if (response.scope && !response.scope.includes('drive.appdata')) {
          reject(
            new Error(
              'Izin Google Drive (appDataFolder) belum dicentang. Silakan login ulang dan centang izin Google Drive.'
            )
          );
          return;
        }

        const expiresInSec = Number(response.expires_in) || 3600;
        saveSessionToken(response.access_token, Date.now() + expiresInSec * 1000);
        updateStatus('Syncing...', 'info');

        await fetchUserProfile();

        try {
          if (skipPull) {
            const remoteFile = await findFile(DRIVE_DB_FILENAME);
            resolve({ signedIn: true, remoteFile });
            return;
          }
          const syncResult = await syncNow();
          resolve(syncResult);
        } catch (err) {
          updateStatus('Error', 'danger');
          reject(err);
        }
      },
      error_callback: (err) => {
        reject(new Error(formatGisError(err)));
      }
    });

    const requestOptions = { prompt };
    const savedProfile = getUserProfile();
    if (savedProfile?.email && prompt !== 'select_account') {
      requestOptions.hint = savedProfile.email;
    }
    tokenClient.requestAccessToken(requestOptions);
  });
}

/**
 * Revoke the active Google OAuth token (if available) and return to Local Mode.
 */
export function signOut() {
  const tokenToRevoke = accessToken;
  clearSessionToken();
  removeStorageItem(STORAGE_KEY_USER_PROFILE);

  const relayUrl = getAuthRelayUrl();
  if (relayUrl) {
    fetch(`${relayUrl}/web-auth/logout`, {
      method: 'POST',
      credentials: 'include'
    }).catch(() => {});
  }

  if (tokenToRevoke && typeof google !== 'undefined' && google?.accounts?.oauth2?.revoke) {
    try {
      google.accounts.oauth2.revoke(tokenToRevoke, () => {});
    } catch {
      // Ignore revoke errors on sign-out
    }
  }

  updateStatus('Local Mode', 'secondary');
}

/**
 * Find a file by exact name inside Google Drive appDataFolder.
 * @param {string} name
 * @returns {Promise<{ id: string, name: string, modifiedTime: string, md5Checksum?: string, size?: string } | null>}
 */
export async function findFile(name) {
  const escapedName = String(name).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  const query = `name = '${escapedName}' and trashed = false`;
  const params = new URLSearchParams({
    spaces: 'appDataFolder',
    q: query,
    fields: 'files(id,name,modifiedTime,md5Checksum,size)',
    pageSize: '1'
  });

  const response = await authFetch(`${DRIVE_FILES_API}?${params.toString()}`);
  const data = await response.json();
  return data.files?.[0] || null;
}

/**
 * List all delta_*.json files in Google Drive appDataFolder ordered by name ascending.
 * @returns {Promise<Array<{ id: string, name: string, modifiedTime: string, size?: string }>>}
 */
export async function listDeltaFiles() {
  const files = [];
  let pageToken = null;

  do {
    const params = new URLSearchParams({
      spaces: 'appDataFolder',
      q: "name contains 'delta_' and trashed = false",
      orderBy: 'name asc',
      fields: 'nextPageToken,files(id,name,modifiedTime,size)',
      pageSize: '1000'
    });
    if (pageToken) {
      params.set('pageToken', pageToken);
    }

    const response = await authFetch(`${DRIVE_FILES_API}?${params.toString()}`);
    const data = await response.json();
    for (const file of data.files || []) {
      if (file?.name?.startsWith('delta_') && file.name.endsWith('.json')) {
        files.push(file);
      }
    }
    pageToken = data.nextPageToken || null;
  } while (pageToken);

  files.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return files;
}

/**
 * Create or update a file in Google Drive appDataFolder using multipart upload.
 * @param {{ fileId?: string | null, name: string, mimeType?: string, blobOrBytes: Blob | Uint8Array | ArrayBuffer }} options
 * @returns {Promise<{ id: string, modifiedTime: string, md5Checksum?: string }>}
 */
export async function uploadMultipart({ fileId = null, name, mimeType = 'application/octet-stream', blobOrBytes }) {
  const { boundary, body } = buildMultipartBody({
    fileId,
    name,
    mimeType,
    blobOrBytes
  });

  const baseUrl = fileId ? `${DRIVE_UPLOAD_API}/${encodeURIComponent(fileId)}` : DRIVE_UPLOAD_API;
  const method = fileId ? 'PATCH' : 'POST';
  const url = `${baseUrl}?uploadType=multipart&fields=id,modifiedTime,md5Checksum`;

  const response = await authFetch(url, {
    method,
    headers: {
      'Content-Type': `multipart/related; boundary=${boundary}`
    },
    body
  });

  return response.json();
}

/**
 * Upload a JSON delta file (delta_<YYYYMMDDTHHMMSSmmmZ>_<4hex>.json) to Google Drive appDataFolder.
 * @param {Array<{ sql: string, bind: Array, relasiRefIndex?: number, relasiParamIndex?: number }>} ops
 * @returns {Promise<{ id: string, filename: string, uploaded: object }>}
 */
export async function uploadDelta(ops) {
  if (!Array.isArray(ops) || ops.length === 0) {
    throw new Error('uploadDelta(ops) requires a non-empty array of operations.');
  }

  const now = new Date();
  const id = `${formatUtcCompactTimestamp(now)}_${randomHex4()}`;
  const filename = `delta_${id}.json`;
  const payload = {
    v: 1,
    id,
    ts: now.toISOString(),
    ops
  };

  const uploaded = await uploadMultipart({
    name: filename,
    mimeType: 'application/json',
    blobOrBytes: new Blob([JSON.stringify(payload)], { type: 'application/json' })
  });

  return { id, filename, uploaded };
}

/**
 * Download raw file bytes from Google Drive appDataFolder.
 * @param {string} fileId
 * @returns {Promise<Uint8Array>}
 */
export async function downloadFileBytes(fileId) {
  const url = `${DRIVE_FILES_API}/${encodeURIComponent(fileId)}?alt=media`;
  const response = await authFetch(url);
  const buffer = await response.arrayBuffer();
  return new Uint8Array(buffer);
}

/**
 * Pull aruslog.sqlite snapshot and unseen delta_*.json files from Google Drive,
 * or initialize Drive from local DB if Drive has neither snapshot nor deltas.
 * @param {{ force?: boolean }} [options]
 * @returns {Promise<object>}
 */
export async function pullIfNewer({ force = false } = {}) {
  if (!isSignedIn()) {
    return { status: 'unauthenticated' };
  }
  if (!isOnline()) {
    updateStatus('Offline', 'warning');
    return { status: 'offline' };
  }

  const [remoteSnapshot, deltaFiles] = await Promise.all([findFile(DRIVE_DB_FILENAME), listDeltaFiles()]);

  if (!remoteSnapshot && deltaFiles.length === 0) {
    return saveToDrive({ force: true });
  }

  let importedSnapshot = false;
  const lastKnownSnapshotTime = getSnapshotTime();

  if (remoteSnapshot && (force || remoteSnapshot.modifiedTime !== lastKnownSnapshotTime)) {
    updateStatus('Syncing...', 'info');
    const bytes = await downloadFileBytes(remoteSnapshot.id);

    isPulling = true;
    try {
      await db.importDb(bytes);
    } finally {
      isPulling = false;
    }

    setSnapshotTime(remoteSnapshot.modifiedTime);
    setStorageItem(STORAGE_KEY_FILE_ID, remoteSnapshot.id);
    importedSnapshot = true;
  } else if (remoteSnapshot) {
    setStorageItem(STORAGE_KEY_FILE_ID, remoteSnapshot.id);
  }

  const appliedSet = await getAppliedDeltas();
  let appliedDeltas = 0;

  // Migration for databases that predate SYNC_APPLIED (empty table): treat deltas the old
  // localStorage list recorded, or older than the snapshot, as already applied — once.
  if (appliedSet.size === 0) {
    const legacy = getLegacyAppliedDeltas();
    const snapMs = Date.parse(getSnapshotTime() || '');
    const alreadyIn = deltaFiles
      .map((file) => ({ id: extractDeltaIdFromName(file.name), ms: Date.parse(file.modifiedTime || '') }))
      .filter((d) => d.id && (legacy.has(d.id) || d.ms < snapMs))
      .map((d) => d.id);
    await markDeltasApplied(alreadyIn);
    alreadyIn.forEach((id) => appliedSet.add(id));
    removeStorageItem(STORAGE_KEY_APPLIED_DELTAS);
  }

  for (const file of deltaFiles) {
    const deltaId = extractDeltaIdFromName(file.name);
    // Apply every delta this DB doesn't contain yet, recording it in the same transaction.
    if (!deltaId || appliedSet.has(deltaId)) {
      continue;
    }

    updateStatus('Syncing...', 'info');
    const bytes = await downloadFileBytes(file.id);
    const delta = JSON.parse(new TextDecoder().decode(bytes));

    if (!isValidDeltaPayload(delta)) {
      throw new Error(`Format delta tidak valid pada ${file.name}`);
    }

    isPulling = true;
    try {
      await db.transaction([...toIdempotentOps(delta.ops), { sql: MARK_APPLIED_SQL, bind: [deltaId] }]);
    } finally {
      isPulling = false;
    }

    appliedSet.add(deltaId);
    appliedDeltas += 1;
  }

  if (importedSnapshot || appliedDeltas > 0) {
    if (getPendingDeltas().length === 0) {
      removeStorageItem(STORAGE_KEY_DIRTY);
    }
    updateStatus('Saved to Drive ✓', 'success');

    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('aruslog:db-updated'));
    }

    return {
      status: 'pulled',
      modifiedTime: remoteSnapshot?.modifiedTime || null,
      fileId: remoteSnapshot?.id || null,
      importedSnapshot,
      appliedDeltas
    };
  }

  updateStatus('Saved to Drive ✓', 'success');
  return {
    status: 'up-to-date',
    modifiedTime: remoteSnapshot?.modifiedTime || null,
    fileId: remoteSnapshot?.id || null,
    importedSnapshot: false,
    appliedDeltas: 0
  };
}

/**
 * Save local SQLite database to Google Drive appDataFolder with conflict detection.
 * @param {{ force?: boolean }} [options]
 * @returns {Promise<object>}
 */
export async function saveToDrive({ force = false } = {}) {
  if (!isOnline()) {
    setStorageItem(STORAGE_KEY_DIRTY, '1');
    updateStatus('Offline (Pending)', 'warning');
    return { status: 'offline' };
  }

  if (!isSignedIn()) {
    return { status: 'unauthenticated' };
  }

  updateStatus('Syncing...', 'info');

  const remote = await findFile(DRIVE_DB_FILENAME);
  const lastKnownSnapshotTime = getSnapshotTime();

  if (remote && remote.modifiedTime !== lastKnownSnapshotTime && !force) {
    updateStatus('Sync Conflict', 'danger');
    return {
      status: 'conflict',
      remoteModifiedTime: remote.modifiedTime,
      localModifiedTime: lastKnownSnapshotTime
    };
  }

  // This replaces Drive with the local DB, so deltas present now are superseded: delete them
  // after upload, otherwise they would be replayed on top of the new snapshot.
  // They are also marked applied in the uploaded DB, so if a delete fails they're skipped.
  const supersededDeltas = await listDeltaFiles();
  await markDeltasApplied(supersededDeltas.map((file) => extractDeltaIdFromName(file.name)).filter(Boolean));
  const bytes = await db.exportDb();
  // Trust only what Drive returns now. A remembered file id can belong to another Google
  // client's appDataFolder (e.g. after switching MCP server), where PATCH would fail.
  const targetFileId = remote?.id || null;
  const uploaded = await uploadMultipart({
    fileId: targetFileId,
    name: DRIVE_DB_FILENAME,
    mimeType: 'application/x-sqlite3',
    blobOrBytes: bytes
  });
  await Promise.all(supersededDeltas.map((file) => deleteDriveFile(file.id).catch(() => {})));

  setStorageItem(STORAGE_KEY_FILE_ID, uploaded.id);
  setSnapshotTime(uploaded.modifiedTime);
  clearPendingDeltas();
  removeStorageItem(STORAGE_KEY_DIRTY);
  updateStatus('Saved to Drive ✓', 'success');

  return {
    status: 'saved',
    modifiedTime: uploaded.modifiedTime,
    fileId: uploaded.id
  };
}

/**
 * Compact remote delta_*.json files into a fresh aruslog.sqlite snapshot on Google Drive.
 * @returns {Promise<object>}
 */
export function compactSnapshot() {
  return runSerializedSync(async () => {
    if (!isOnline()) {
      setStorageItem(STORAGE_KEY_DIRTY, '1');
      updateStatus('Offline (Pending)', 'warning');
      return { status: 'offline' };
    }

    if (!isSignedIn()) {
      return { status: 'unauthenticated' };
    }

    updateStatus('Syncing...', 'info');

    // Upload this device's pending changes before pulling: a pull may import the remote
    // snapshot over the local DB. (Inline, not flushPendingDeltas(): we already hold the
    // sync queue, and re-entering it would deadlock.)
    const pending = getPendingDeltas();
    if (pending.length > 0) {
      const { id } = await uploadDelta(pending);
      await markDeltasApplied([id]);
      clearPendingDeltas();
    }
    await pullIfNewer();

    // Delete only deltas this device has applied (and so are in the snapshot being uploaded).
    // One uploaded by another device after the pull above stays and is applied next time.
    const applied = await getAppliedDeltas();
    const deltasToDelete = (await listDeltaFiles()).filter((file) =>
      applied.has(extractDeltaIdFromName(file.name))
    );
    const remoteSnapshot = await findFile(DRIVE_DB_FILENAME);
    const bytes = await db.exportDb();
    const targetFileId = remoteSnapshot?.id || null;

    const uploaded = await uploadMultipart({
      fileId: targetFileId,
      name: DRIVE_DB_FILENAME,
      mimeType: 'application/x-sqlite3',
      blobOrBytes: bytes
    });

    await Promise.all(deltasToDelete.map((file) => deleteDriveFile(file.id).catch(() => {})));

    setStorageItem(STORAGE_KEY_FILE_ID, uploaded.id);
    setSnapshotTime(uploaded.modifiedTime);
    clearPendingDeltas();
    removeStorageItem(STORAGE_KEY_DIRTY);
    updateStatus('Saved to Drive ✓', 'success');

    return {
      status: 'compacted',
      modifiedTime: uploaded.modifiedTime,
      fileId: uploaded.id,
      deletedDeltas: deltasToDelete.length
    };
  });
}

async function flushPendingDeltas() {
  return runSerializedSync(async () => {
    if (!isOnline()) {
      updateStatus('Offline (Pending)', 'warning');
      return { status: 'offline' };
    }

    if (!isSignedIn()) {
      return { status: 'unauthenticated' };
    }

    const pending = getPendingDeltas();
    if (pending.length === 0) {
      if (getStorageItem(STORAGE_KEY_DIRTY) === '1') {
        return null;
      }
      return { status: 'empty' };
    }

    updateStatus('Syncing...', 'info');
    const { id } = await uploadDelta(pending);
    // Our own changes are already in the local DB; record that so our next snapshot says so.
    await markDeltasApplied([id]);
    clearPendingDeltas();
    removeStorageItem(STORAGE_KEY_DIRTY);
    updateStatus('Saved to Drive ✓', 'success');

    const remoteDeltas = await listDeltaFiles();
    if (remoteDeltas.length >= COMPACT_THRESHOLD) {
      return { status: 'needs-compact', deltaId: id, remoteDeltaCount: remoteDeltas.length };
    }

    return { status: 'flushed', deltaId: id, remoteDeltaCount: remoteDeltas.length };
  }).then(async (res) => {
    if (res?.status === 'needs-compact') {
      return compactSnapshot();
    }
    if (res === null && getStorageItem(STORAGE_KEY_DIRTY) === '1') {
      return uploadAuthoritativeSnapshot();
    }
    return res;
  });
}

/**
 * Two-way sync that never overwrites remote changes: upload only this device's pending
 * deltas (or, when a full snapshot is required, compact — which pulls first), then pull
 * deltas written elsewhere (e.g. by the MCP server).
 * @returns {Promise<object>} the pull result, or the compaction result.
 */
export async function syncNow() {
  const flushed = await flushPendingDeltas();
  await retryPendingAttachments().catch(() => {});
  if (flushed?.status === 'compacted' || flushed?.status === 'saved') return flushed;
  return pullIfNewer();
}

/**
 * Merge Drive's data into this device, then make the merged result Drive's snapshot.
 * Order matters: merge the snapshot, adopt its timestamp so the next pull doesn't import it
 * over the merge, apply Drive's remaining deltas, then upload as the new truth.
 * @returns {Promise<{ added: number, updated: number }>}
 */
export function mergeWithDrive() {
  return runSerializedSync(async () => {
    const remote = await findFile(DRIVE_DB_FILENAME);
    let stats = { added: 0, updated: 0 };
    if (remote) {
      const bytes = await downloadFileBytes(remote.id);
      isPulling = true; // our own upload below replaces auto-save's
      try {
        stats = await db.mergeDb(bytes);
      } finally {
        isPulling = false;
      }
      setSnapshotTime(remote.modifiedTime);
      setStorageItem(STORAGE_KEY_FILE_ID, remote.id);
      await pullIfNewer();
    }
    await saveToDrive({ force: true });
    return stats;
  });
}

/**
 * Upload the local DB as the new snapshot without pulling first. Used after a restore/import
 * or reset (changes no delta can express), where local is authoritative: pulling first would
 * import the remote snapshot over the user's restore.
 */
function uploadAuthoritativeSnapshot() {
  return runSerializedSync(() => saveToDrive({ force: true }));
}

function requiresFullSnapshot(event) {
  if (event?.type === 'importDb' || event?.type === 'mergeDb') {
    return true;
  }
  const ops = Array.isArray(event?.ops) ? event.ops : [];
  return ops.some((op) => FULL_SNAPSHOT_DELETE_RE.test(op?.sql || ''));
}

/**
 * Subscribe to database writes for debounced delta auto-save and online/offline sync handling.
 */
export function enableAutoSave() {
  if (!autoSaveUnsubscribe) {
    autoSaveUnsubscribe = db.onWrite((event) => {
      if (isPulling || isBookkeepingOnly(event)) return;

      if (autoSaveTimer) {
        clearTimeout(autoSaveTimer);
        autoSaveTimer = null;
      }

      if (requiresFullSnapshot(event)) {
        setStorageItem(STORAGE_KEY_DIRTY, '1');

        if (!isOnline()) {
          updateStatus('Offline (Pending)', 'warning');
          return;
        }
        if (!isSignedIn()) {
          return;
        }

        uploadAuthoritativeSnapshot().catch(() => {
          if (!isOnline()) {
            updateStatus('Offline (Pending)', 'warning');
          }
        });
        return;
      }

      appendOpsToPending(event?.ops || []);
      setStorageItem(STORAGE_KEY_DIRTY, '1');

      if (!isOnline()) {
        updateStatus('Offline (Pending)', 'warning');
        return;
      }

      if (!isSignedIn()) {
        return;
      }

      updateStatus('Syncing...', 'info');
      autoSaveTimer = setTimeout(() => {
        autoSaveTimer = null;
        flushPendingDeltas().catch(() => {
          if (!isOnline()) {
            updateStatus('Offline (Pending)', 'warning');
          }
        });
      }, AUTO_SAVE_DEBOUNCE_MS);
    });
  }

  if (!autoSaveListenersBound && typeof window !== 'undefined') {
    autoSaveListenersBound = true;

    window.addEventListener('online', async () => {
      if (!isSignedIn()) return;

      updateStatus('Syncing...', 'info');
      try {
        await syncNow();
      } catch {
        if (!isOnline()) {
          updateStatus('Offline (Pending)', 'warning');
        }
      }
    });

    window.addEventListener('offline', () => {
      updateStatus('Offline', 'warning');
    });
  }
}

function canvasToBlob(canvas, type, quality) {
  return new Promise((resolve) => {
    canvas.toBlob((result) => resolve(result || null), type, quality);
  });
}

async function decodeImageSource(blob) {
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(blob);
      return {
        source: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        cleanup: () => bitmap.close?.()
      };
    } catch {
      // Fall back to HTMLImageElement decoding below
    }
  }

  if (typeof Image === 'undefined' || typeof URL === 'undefined' || !URL.createObjectURL) {
    return null;
  }

  const objectUrl = URL.createObjectURL(blob);
  try {
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Failed to decode image'));
      el.src = objectUrl;
    });
    return {
      source: img,
      width: img.naturalWidth || img.width,
      height: img.naturalHeight || img.height,
      cleanup: () => URL.revokeObjectURL(objectUrl)
    };
  } catch (err) {
    URL.revokeObjectURL(objectUrl);
    throw err;
  }
}

/**
 * Compress and optionally downscale an image Blob via canvas (WebP with JPEG fallback).
 * Skips SVG and GIF images and keeps the original if compression does not reduce size.
 * @param {Blob} blob
 * @param {number} [maxDim=1600]
 * @param {number} [quality=0.8]
 * @returns {Promise<{ blob: Blob, ext: string | null }>}
 */
export async function compressImageBlob(blob, maxDim = 1600, quality = 0.8) {
  if (!(blob instanceof Blob)) {
    return { blob, ext: null };
  }

  const mime = String(blob.type || '').toLowerCase();
  if (mime === 'image/svg+xml' || mime === 'image/gif') {
    return { blob, ext: null };
  }

  if (typeof document === 'undefined') {
    return { blob, ext: null };
  }

  let decoded = null;
  try {
    decoded = await decodeImageSource(blob);
    if (!decoded || decoded.width <= 0 || decoded.height <= 0) {
      return { blob, ext: null };
    }

    const largest = Math.max(decoded.width, decoded.height);
    const scale = largest > maxDim ? maxDim / largest : 1;
    const targetWidth = Math.max(1, Math.round(decoded.width * scale));
    const targetHeight = Math.max(1, Math.round(decoded.height * scale));

    const canvas = document.createElement('canvas');
    canvas.width = targetWidth;
    canvas.height = targetHeight;

    const ctx = canvas.getContext('2d');
    if (!ctx) {
      return { blob, ext: null };
    }
    ctx.drawImage(decoded.source, 0, 0, targetWidth, targetHeight);

    let compressed = await canvasToBlob(canvas, 'image/webp', quality);
    let ext = '.webp';
    if (!compressed || compressed.type !== 'image/webp') {
      compressed = await canvasToBlob(canvas, 'image/jpeg', quality);
      ext = '.jpg';
    }

    if (!compressed || compressed.size >= blob.size) {
      return { blob, ext: null };
    }

    return { blob: compressed, ext };
  } catch {
    return { blob, ext: null };
  } finally {
    decoded?.cleanup?.();
  }
}

/**
 * Gzip-compress a PDF Blob using CompressionStream if available and smaller than original.
 * @param {Blob} blob
 * @returns {Promise<{ blob: Blob, gzipped: boolean }>}
 */
export async function compressPdfBlob(blob) {
  if (!(blob instanceof Blob) || typeof CompressionStream === 'undefined') {
    return { blob, gzipped: false };
  }

  try {
    const gzStream = blob.stream().pipeThrough(new CompressionStream('gzip'));
    const gzBlob = await new Response(gzStream).blob();
    if (gzBlob.size < blob.size) {
      return { blob: gzBlob, gzipped: true };
    }
    return { blob, gzipped: false };
  } catch {
    return { blob, gzipped: false };
  }
}

/**
 * Decompress a Blob if it starts with the gzip magic bytes (0x1f, 0x8b).
 * @param {Blob} blob
 * @param {string} filename
 * @returns {Promise<Blob>}
 */
export async function decompressIfGzipped(blob, filename) {
  if (!(blob instanceof Blob) || blob.size < 2 || typeof DecompressionStream === 'undefined') {
    return blob;
  }

  try {
    const header = new Uint8Array(await blob.slice(0, 2).arrayBuffer());
    if (header[0] !== 0x1f || header[1] !== 0x8b) {
      return blob;
    }

    const decompressedStream = blob.stream().pipeThrough(new DecompressionStream('gzip'));
    const decompressedBuffer = await new Response(decompressedStream).arrayBuffer();
    const baseName = String(filename || '')
      .replace(/\.gz$/i, '')
      .toLowerCase();
    const type = baseName.endsWith('.pdf') ? 'application/pdf' : 'application/octet-stream';
    return new Blob([decompressedBuffer], { type });
  } catch {
    return blob;
  }
}

/**
 * Compress (when beneficial), save locally, and upload an attachment to Google Drive appDataFolder.
 * @param {string} filename
 * @param {Blob|File} blob
 * @returns {Promise<string>}
 */
export async function uploadAttachment(filename, blob) {
  let finalFilename = filename;
  let finalBlob = blob;

  const mimeType = String(blob?.type || '').toLowerCase();
  if (mimeType.startsWith('image/')) {
    const { blob: compressedBlob, ext } = await compressImageBlob(blob);
    if (ext) {
      finalBlob = compressedBlob;
      finalFilename = /\.[^.]+$/.test(finalFilename)
        ? finalFilename.replace(/\.[^.]+$/, ext)
        : `${finalFilename}${ext}`;
    }
  } else if (mimeType === 'application/pdf' || String(finalFilename).toLowerCase().endsWith('.pdf')) {
    const { blob: pdfBlob, gzipped } = await compressPdfBlob(blob);
    if (gzipped) {
      finalBlob = pdfBlob;
      if (!String(finalFilename).toLowerCase().endsWith('.gz')) {
        finalFilename = `${finalFilename}.gz`;
      }
    }
  }

  const savedName = await saveAttachment(finalFilename, finalBlob);
  touchAttachmentCache(savedName);
  await saveAttachmentToLocalDir(savedName, finalBlob).catch(() => {});

  // Saved locally either way; if Drive can't take it now, queue it so syncNow() retries.
  if (await pushAttachmentToDrive(savedName, finalBlob)) {
    pruneAttachmentCache().catch(() => {});
  } else {
    setPendingAttachments([...new Set([...getPendingAttachments(), savedName])]);
  }

  return savedName;
}

const STORAGE_KEY_PENDING_ATTACHMENTS = 'aruslog_pending_attachments';

function getPendingAttachments() {
  try {
    const list = JSON.parse(getStorageItem(STORAGE_KEY_PENDING_ATTACHMENTS) || '[]');
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

function setPendingAttachments(list) {
  if (list.length) setStorageItem(STORAGE_KEY_PENDING_ATTACHMENTS, JSON.stringify(list));
  else removeStorageItem(STORAGE_KEY_PENDING_ATTACHMENTS);
  updateStatus('', 'secondary'); // refresh the "N belum tersinkron" count
}

/** Attachments saved on this device that haven't reached Drive yet. */
export function getPendingAttachmentCount() {
  return getPendingAttachments().length;
}

async function pushAttachmentToDrive(savedName, blob) {
  if (!isSignedIn() || !isOnline()) return false;
  try {
    const driveName = `att_${savedName}`;
    const existing = await findFile(driveName);
    await uploadMultipart({
      fileId: existing?.id || null,
      name: driveName,
      mimeType: savedName.toLowerCase().endsWith('.gz') ? 'application/gzip' : blob?.type || 'application/octet-stream',
      blobOrBytes: blob
    });
    return true;
  } catch {
    return false;
  }
}

/** Retry queued attachment uploads (called from syncNow). */
export async function retryPendingAttachments() {
  const pending = getPendingAttachments();
  if (!pending.length || !isSignedIn() || !isOnline()) return;
  const left = [];
  for (const name of pending) {
    const blob = await readAttachment(name).catch(() => null);
    if (!blob) continue; // gone from this device: nothing left to upload
    if (!(await pushAttachmentToDrive(name, blob))) left.push(name);
  }
  setPendingAttachments(left);
}

function getAttachmentCacheMap() {
  const raw = getStorageItem(STORAGE_KEY_ATTACHMENT_CACHE);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function saveAttachmentCacheMap(map) {
  setStorageItem(STORAGE_KEY_ATTACHMENT_CACHE, JSON.stringify(map));
}

function touchAttachmentCache(filename) {
  if (!filename) return;
  const map = getAttachmentCacheMap();
  map[filename] = Date.now();
  saveAttachmentCacheMap(map);
}

/**
 * Prune expired (>7d) or excess (>30) locally cached attachments when signed into Google Drive.
 * Never deletes local attachments in Local Mode.
 */
export async function pruneAttachmentCache({ forceAll = false } = {}) {
  if (!isSignedIn()) {
    return { deleted: 0, remaining: 0, skipped: true };
  }

  const pendingSet = new Set(getPendingAttachments());
  const files = (await listAttachments()).filter((name) => !pendingSet.has(name));
  if (forceAll) {
    for (const name of files) {
      await deleteAttachment(name);
    }
    removeStorageItem(STORAGE_KEY_ATTACHMENT_CACHE);
    return { deleted: files.length, remaining: 0 };
  }

  const now = Date.now();
  const map = getAttachmentCacheMap();
  const entries = files.map((name) => ({
    name,
    ts: Number.isFinite(Number(map[name])) ? Number(map[name]) : now
  }));

  let deleted = 0;
  const survivors = [];
  for (const item of entries) {
    if (now - item.ts > ATTACHMENT_CACHE_TTL_MS) {
      await deleteAttachment(item.name);
      delete map[item.name];
      deleted += 1;
    } else {
      survivors.push(item);
    }
  }

  if (survivors.length > ATTACHMENT_CACHE_MAX_ITEMS) {
    survivors.sort((a, b) => a.ts - b.ts);
    const excess = survivors.length - ATTACHMENT_CACHE_MAX_ITEMS;
    for (let i = 0; i < excess; i++) {
      await deleteAttachment(survivors[i].name);
      delete map[survivors[i].name];
      deleted += 1;
    }
  }

  for (const item of survivors) {
    if (map[item.name] === undefined) {
      map[item.name] = item.ts;
    }
  }
  saveAttachmentCacheMap(map);
  return { deleted, remaining: files.length - deleted };
}

export async function clearLocalAttachmentCache() {
  return pruneAttachmentCache({ forceAll: true });
}

export async function getLocalAttachmentCacheCount() {
  try {
    return (await listAttachments()).length;
  } catch {
    return 0;
  }
}

/**
 * Upload a file directly to Google Drive appDataFolder using its exact filename
 * without caching it in local OPFS/IDB (useful for bulk v1 migration).
 * @param {File} file
 */
export async function importAttachmentToDrive(file) {
  if (!isSignedIn() || !isOnline()) {
    throw new Error('Masuk ke Google Drive terlebih dahulu saat online.');
  }
  const driveName = `att_${file.name}`;
  const existing = await findFile(driveName);
  return uploadMultipart({
    fileId: existing?.id || null,
    name: driveName,
    mimeType: file.type || 'application/octet-stream',
    blobOrBytes: file
  });
}

/**
 * Read an attachment from local OPFS/IDB cache, falling back to Google Drive appDataFolder.
 * Transparently decompresses gzip-compressed attachments before returning.
 * @param {string} filename
 * @returns {Promise<Blob | null>}
 */
export async function downloadAttachment(filename) {
  const cached = await readAttachment(filename);
  if (cached) {
    touchAttachmentCache(filename);
    pruneAttachmentCache().catch(() => {});
    return decompressIfGzipped(cached, filename);
  }

  const localDirBlob = await readAttachmentFromLocalDir(filename);
  if (localDirBlob) {
    return decompressIfGzipped(localDirBlob, filename);
  }

  if (!isSignedIn() || !isOnline()) {
    return null;
  }

  const remote = await findFile(`att_${filename}`);
  if (!remote) {
    return null;
  }

  const bytes = await downloadFileBytes(remote.id);
  const blob = new Blob([bytes]);
  await saveAttachment(filename, blob);
  touchAttachmentCache(filename);
  pruneAttachmentCache().catch(() => {});
  return decompressIfGzipped(blob, filename);
}

/**
 * Return current Google Drive sync status metadata.
 * @returns {{ configured: boolean, signedIn: boolean, dirty: boolean, lastSyncedAt: string | null, fileId: string | null, pendingDeltas: number, pendingAttachments: number }}
 */
export function getSyncState() {
  return {
    configured: isConfigured(),
    signedIn: isSignedIn(),
    dirty: getStorageItem(STORAGE_KEY_DIRTY) === '1',
    lastSyncedAt: getSnapshotTime() || null,
    fileId: getStorageItem(STORAGE_KEY_FILE_ID) || null,
    pendingDeltas: getPendingDeltas().length,
    pendingAttachments: getPendingAttachments().length
  };
}
