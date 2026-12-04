import { APP_CONFIG, getGoogleClientId, setGoogleClientId, getAuthRelayUrl, setAuthRelayUrl } from '../config.js';
import { WEBMCP_SYSTEM_PROMPT } from '../components/webmcp.js';
import { escapeHtml, showAlert } from '../utils.js';
import { db, saveAttachment } from '../db/client.js';
import {
  isFileSystemAccessSupported,
  isDirectoryPickerSupported,
  connectLocalSqliteFile,
  connectLocalDirectory,
  getConnectedLocalFile,
  disconnectLocalFile,
  saveAttachmentToLocalDir
} from '../db/local-file.js';
import * as transaksiModel from '../models/transaksi.js';
import * as gdrive from '../sync/gdrive.js';
import { signInGoogleWithProtection, guardLocalImportWhileSignedIn } from '../sync/guard.js';

export const title = 'Pengaturan';

const STYLE_ID = 'aruslog-databases-styles';
const BULK_IMPORT_DEFAULT_HTML = /*html*/ '<i class="fas fa-cloud-upload-alt me-1"></i>Impor Lampiran';
const bulkImportState = {
  active: false,
  done: 0,
  total: 0,
  failed: 0
};

function syncImportButtonUi() {
  const btn = rootContainer?.querySelector('#btn-import-attachments');
  if (!btn) return;
  if (bulkImportState.active) {
    btn.disabled = true;
    btn.innerHTML = /*html*/ `<i class="fas fa-spinner fa-spin me-1"></i>Mengimpor ${bulkImportState.done}/${bulkImportState.total}...`;
  } else {
    btn.disabled = false;
    btn.innerHTML = BULK_IMPORT_DEFAULT_HTML;
  }
}

async function startBackgroundAttachmentImport(files, onProgressRefresh) {
  if (bulkImportState.active || !files.length) return;
  bulkImportState.active = true;
  bulkImportState.done = 0;
  bulkImportState.total = files.length;
  bulkImportState.failed = 0;
  syncImportButtonUi();

  let saved = 0;
  try {
    const localInfo = await getConnectedLocalFile();
    const toDrive = gdrive.isSignedIn();
    const toFolder = Boolean(localInfo?.isFolder);
    const concurrency = toDrive ? 3 : 5;
    let cursor = 0;

    const worker = async () => {
      while (cursor < files.length) {
        const file = files[cursor++];
        try {
          await saveAttachment(file.name, file);
          if (toFolder) await saveAttachmentToLocalDir(file.name, file);
          if (toDrive) await gdrive.importAttachmentToDrive(file);
          saved += 1;
        } catch {
          bulkImportState.failed += 1;
        } finally {
          bulkImportState.done += 1;
          syncImportButtonUi();
        }
      }
    };

    await Promise.all(Array.from({ length: Math.min(concurrency, files.length) }, () => worker()));

    const targetLabel = ['browser', toFolder ? 'folder lokal' : null, toDrive ? 'Google Drive' : null]
      .filter(Boolean)
      .join(', ');
    if (bulkImportState.failed > 0) {
      showAlert(
        `${saved} lampiran diimpor ke ${targetLabel}, ${bulkImportState.failed} gagal.`,
        saved > 0 ? 'warning' : 'error'
      );
    } else {
      showAlert(`${saved} lampiran berhasil diimpor ke ${targetLabel}.`, 'success');
    }
  } catch (err) {
    showAlert(err?.message || 'Gagal mengimpor lampiran.', 'error');
  } finally {
    bulkImportState.active = false;
    syncImportButtonUi();
    if (typeof onProgressRefresh === 'function') {
      await onProgressRefresh().catch(() => {});
    }
  }
}
const DATABASES_CSS = /*css*/ `
  .db-title {
    color: var(--primary-color);
    font-family: var(--font-head);
  }
  .db-card {
    border: 1px solid var(--bs-border-color);
    border-radius: 1rem;
    background-color: var(--bs-card-bg);
    box-shadow: 0 2px 10px color-mix(in srgb, var(--shadow-color, var(--black-color)) 8%, transparent);
  }
  .db-btn-primary {
    background-color: var(--primary-color);
    color: var(--white-color);
    border: none;
  }
  .db-btn-primary:disabled {
    background-color: var(--primary-color);
    color: var(--white-color);
    opacity: 0.65;
  }
  .db-btn-primary:hover,
  .db-btn-primary:focus {
    background-color: var(--primary-color-alt);
    color: var(--white-color);
  }
  .db-btn-outline {
    background-color: transparent;
    color: var(--primary-color);
    border: 1.5px solid var(--primary-color);
  }
  .db-btn-outline:hover,
  .db-btn-outline:focus {
    background-color: color-mix(in srgb, var(--primary-color) 10%, transparent);
    color: var(--primary-color-alt);
  }
  .db-btn-success {
    background-color: var(--green-color);
    color: var(--white-color);
    border: none;
  }
  .db-btn-success:hover,
  .db-btn-success:focus {
    background-color: color-mix(in srgb, var(--green-color) 88%, var(--black-color));
    color: var(--white-color);
  }
  .db-btn-warning {
    background-color: transparent;
    color: var(--yellow-color);
    border: 1.5px solid var(--yellow-color);
  }
  .db-btn-warning:hover,
  .db-btn-warning:focus {
    background-color: color-mix(in srgb, var(--yellow-color) 12%, transparent);
    color: var(--yellow-color);
  }
  .db-btn-danger {
    background-color: transparent;
    color: var(--red-color);
    border: 1.5px solid var(--red-color);
  }
  .db-btn-danger:hover,
  .db-btn-danger:focus {
    background-color: var(--red-color);
    color: var(--white-color);
  }
  .db-input {
    border: none;
    border-bottom: 2px solid color-mix(in srgb, var(--primary-color) 50%, transparent);
    border-radius: 6px 6px 0 0;
    font-weight: 500;
  }
  .db-input:focus {
    border-bottom-color: var(--primary-color);
    box-shadow: none;
  }
  .db-details {
    border: 1px solid var(--bs-border-color);
    border-radius: 0.75rem;
    background: color-mix(in srgb, var(--primary-color) 5%, transparent);
  }
  .db-details summary {
    list-style: none;
    color: var(--primary-color);
    outline: none;
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0.25rem 0.35rem;
    border-radius: 0.5rem;
  }
  .db-details summary::-webkit-details-marker {
    display: none;
  }
  .db-details summary::after {
    content: '\f078';
    font-family: 'Font Awesome 6 Free';
    font-weight: 900;
    font-size: 0.75rem;
    transition: transform 0.2s ease;
  }
  .db-details[open] summary::after {
    transform: rotate(180deg);
  }
  .db-details summary:focus-visible {
    box-shadow: 0 0 0 2px color-mix(in srgb, var(--primary-color) 40%, transparent);
  }
`;

const SQLITE_MAGIC = 'SQLite format 3\0';

let isMounted = false;
let rootContainer = null;
let dbUpdatedHandler = null;

const $ = (sel) => rootContainer?.querySelector(sel);

function formatStamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = Object.assign(document.createElement('a'), { href: url, download: filename, style: 'display:none' });
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function runAction(btn, fn, errPrefix = 'Gagal') {
  const originalHtml = btn?.innerHTML;
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = `<span class="spinner-border spinner-border-sm me-1" aria-hidden="true"></span>${originalHtml}`;
  }
  try {
    await fn();
  } catch (err) {
    showAlert(`${errPrefix}: ${err?.message || err}`, 'danger');
  } finally {
    if (btn && isMounted) {
      btn.disabled = false;
      btn.innerHTML = originalHtml;
    }
    refreshSyncStatus();
  }
}

async function confirmDialog({
  title: dlgTitle,
  text,
  icon = 'warning',
  confirmButtonText = 'Ya, Lanjutkan',
  confirmButtonColor = '#04a5e5'
}) {
  if (window.Swal?.fire) {
    const res = await window.Swal.fire({
      title: dlgTitle,
      text,
      icon,
      showCancelButton: true,
      confirmButtonText,
      cancelButtonText: 'Batal',
      confirmButtonColor,
      reverseButtons: true
    });
    return Boolean(res.isConfirmed);
  }
  return window.confirm(`${dlgTitle}\n\n${text}`);
}

async function refreshSyncStatus() {
  if (!isMounted || !rootContainer) return;
  const state = gdrive.getSyncState();
  let storageMode = 'unavailable';
  try {
    storageMode = await db.getStorageMode();
  } catch {
    /* ignore */
  }
  if (!isMounted || !rootContainer) return;

  const badge = $('#db-drive-status-badge');
  if (badge) {
    const [cls, label] = !navigator.onLine
      ? ['text-bg-warning', 'Offline']
      : state.signedIn
        ? ['text-bg-success', 'Tersambung']
        : ['text-bg-secondary', 'Lokal'];
    badge.className = `badge ${cls}`;
    badge.textContent = label;
  }

  const modeEl = $('#db-storage-mode');
  if (modeEl) modeEl.textContent = storageMode;
  const lastEl = $('#db-drive-last-synced');
  if (lastEl) lastEl.textContent = state.lastSyncedAt || 'Belum pernah sinkronisasi';

  const pendingEl = $('#db-drive-pending-badge');
  if (pendingEl) {
    pendingEl.classList.toggle('d-none', !(state.pendingDeltas > 0));
    if (state.pendingDeltas > 0) pendingEl.textContent = /*css*/ `${state.pendingDeltas} pending delta`;
  }

  const signInBtn = $('#btn-drive-signin');
  const syncBtn = $('#btn-drive-sync');
  const signOutBtn = $('#btn-drive-signout');
  const compactBtn = $('#btn-drive-compact');
  if (signInBtn) {
    signInBtn.classList.toggle('d-none', state.signedIn);
    signInBtn.disabled = !state.configured;
  }
  if (syncBtn) {
    syncBtn.classList.toggle('d-none', !state.signedIn);
    syncBtn.disabled = !state.signedIn;
  }
  if (signOutBtn) {
    signOutBtn.classList.toggle('d-none', !state.signedIn);
    signOutBtn.disabled = !state.signedIn;
  }
  if (compactBtn) compactBtn.disabled = !state.signedIn;
}

async function resolveDriveConflict(info) {
  if (window.Swal?.fire) {
    const res = await window.Swal.fire({
      title: 'Konflik Sinkronisasi Google Drive',
      text: `Salinan Drive (${info.remoteModifiedTime || 'baru'}) lebih baru dari lokal (${info.localModifiedTime || 'tidak diketahui'}). Pilih tindakan:`,
      icon: 'warning',
      showCancelButton: true,
      showDenyButton: true,
      confirmButtonText: 'Timpa Drive',
      denyButtonText: 'Muat Salinan Drive',
      cancelButtonText: 'Batal',
      confirmButtonColor: '#d20f39',
      denyButtonColor: '#04a5e5'
    });
    if (res.isConfirmed) {
      const forced = await gdrive.saveToDrive({ force: true });
      if (forced?.status === 'saved') showAlert('Database lokal menimpa salinan Drive.', 'success');
    } else if (res.isDenied) {
      const pulled = await gdrive.pullIfNewer({ force: true });
      if (pulled?.status === 'pulled') showAlert('Salinan Google Drive berhasil dimuat.', 'success');
    }
    return;
  }
  if (window.confirm('Konflik sinkronisasi. OK untuk timpa Drive dengan data lokal?')) {
    await gdrive.saveToDrive({ force: true });
    showAlert('Database lokal menimpa salinan Drive.', 'success');
  }
}

async function handleDriveSync() {
  const state = gdrive.getSyncState();
  const res = state.dirty || state.pendingDeltas > 0 ? await gdrive.saveToDrive() : await gdrive.pullIfNewer();
  if (!isMounted) return;
  if (res?.status === 'conflict') await resolveDriveConflict(res);
  else if (res?.status === 'saved') showAlert('Database berhasil disimpan ke Google Drive.', 'success');
  else if (res?.status === 'pulled') showAlert('Database terbaru dimuat dari Google Drive.', 'success');
  else if (res?.status === 'offline')
    showAlert('Sedang offline. Perubahan ditandai untuk sinkronisasi nanti.', 'warning');
  else if (res?.status === 'unauthenticated') showAlert('Silakan masuk ke Google Drive terlebih dahulu.', 'warning');
  else showAlert('Database sudah sinkron dengan Google Drive.', 'info');
}

async function handleRestoreSqlite(event) {
  const input = event.target;
  const file = input?.files?.[0];
  if (!file) return;
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (!isMounted) return;
    const validHeader =
      bytes.byteLength >= SQLITE_MAGIC.length && [...SQLITE_MAGIC].every((ch, i) => bytes[i] === ch.charCodeAt(0));
    if (!validHeader) {
      showAlert('File yang dipilih bukan database SQLite yang valid.', 'danger');
      return;
    }
    const decision = await guardLocalImportWhileSignedIn(file.name);
    if (decision === 'cancel' || !isMounted) return;

    if (decision === 'proceed') {
      const ok = await confirmDialog({
        title: 'Pulihkan Database SQLite?',
        text: `Database lokal saat ini akan digantikan oleh "${file.name}".`,
        confirmButtonText: 'Ya, Pulihkan',
        confirmButtonColor: '#d20f39'
      });
      if (!ok || !isMounted) return;
    }

    await db.importDb(bytes);
    if (decision === 'overwrite_drive') {
      await gdrive.saveToDrive({ force: true });
    }
    window.dispatchEvent(new CustomEvent('aruslog:db-updated'));
    showAlert('Database SQLite berhasil dipulihkan.', 'success');
    refreshSyncStatus();
  } catch (err) {
    showAlert(`Gagal memulihkan SQLite: ${err?.message || err}`, 'danger');
  } finally {
    if (input) input.value = '';
  }
}

function buildHtml() {
  return /*html*/ `
    <div class="container py-3 pb-5">
      <div class="row g-3 justify-content-center">
        <div class="col-12 col-lg-8 d-flex flex-column gap-3">
          <div class="d-flex flex-wrap justify-content-between align-items-center gap-2 mb-3">
            <h1 class="h4 fw-bold mb-0 db-title"><i class="fas fa-cog me-2" aria-hidden="true"></i>Pengaturan</h1>
            <div class="d-flex flex-wrap align-items-center gap-2">
              <span id="db-drive-status-badge" class="badge text-bg-secondary">Lokal</span>
              <span id="db-drive-pending-badge" class="badge d-none" style="background-color: var(--primary-color); color: var(--white-color);">0 pending delta</span>
              <button type="button" id="btn-copy-ai-prompt" class="btn btn-sm db-btn-outline"><i class="fas fa-copy py-1 me-1"></i>Salin Prompt AI</button>
            </div>
          </div>
          <div class="card db-card rounded-4">
            <div class="card-header bg-transparent border-0 pt-3 px-3">
              <h2 class="h6 fw-bold mb-0"><i class="fab fa-google-drive me-2" style="color: var(--green-color);" aria-hidden="true"></i>Google Drive Sync</h2>
            </div>
            <div class="card-body">
              <div class="small text-muted mb-3">Sinkronisasi terakhir: <span id="db-drive-last-synced" class="fw-semibold" style="color: var(--black-color);">-</span></div>
              <div class="d-flex flex-wrap gap-2 mb-3">
                <button type="button" id="btn-drive-signin" class="btn db-btn-primary flex-fill"><i class="fab fa-google me-1"></i>Masuk dengan Google</button>
                <button type="button" id="btn-drive-sync" class="btn db-btn-success flex-fill d-none"><i class="fas fa-sync me-1"></i>Sync Sekarang</button>
                <button type="button" id="btn-drive-signout" class="btn btn-outline-secondary flex-fill d-none"><i class="fas fa-sign-out-alt me-1"></i>Sign out</button>
              </div>
              <details class="db-details p-2">
                <summary class="small fw-semibold user-select-none" style="cursor:pointer">Pengaturan Lanjutan</summary>
                <div class="pt-3 d-flex flex-column gap-3">
                  <div class="d-flex justify-content-between align-items-center small">
                    <span class="text-muted">Mode Penyimpanan</span>
                    <span id="db-storage-mode" class="badge bg-body-secondary text-body border">-</span>
                  </div>
                  <div>
                    <div class="d-flex justify-content-between align-items-center flex-wrap gap-1 mb-1">
                      <label for="db-auth-relay-url" class="form-label small fw-semibold mb-0">URL MCP Server <span class="text-muted fw-normal">(Opsional)</span></label>
                      <a href="${APP_CONFIG.repo}/blob/main/mcp-server/README.md" target="_blank" rel="noopener noreferrer" class="small text-decoration-none" style="color: var(--primary-color); font-size: 0.875rem;"><i class="fas fa-book-open me-1" aria-hidden="true"></i><i>Panduan</i></a>
                    </div>
                    <div class="input-group py-2">
                      <input type="url" id="db-auth-relay-url" class="form-control" placeholder="https://aruslog-mcp.example.workers.dev" value="${escapeHtml(getAuthRelayUrl())}">
                      <button type="button" id="btn-save-auth-relay" class="btn db-btn-outline text-nowrap">Simpan</button>
                    </div>
                    <div class="small text-muted">Otomatis menyinkronkan Google Client ID &amp; pembaruan sesi Google Drive setiap 1 jam.</div>
                  </div>
                  <div class="pt-1">
                    <button type="button" id="btn-drive-compact" class="btn btn-sm db-btn-warning py-2 w-100" title="Gabungkan riwayat delta di Drive ke snapshot utama agar sync lebih cepat"><i class="fas fa-compress-alt me-1"></i>Padatkan Data Drive</button>
                  </div>
                </div>
              </details>
            </div>
          </div>

          <div class="card db-card rounded-4 flex-grow-1">
            <div class="card-header bg-transparent border-0 pt-3 px-3"><h2 class="h6 fw-bold mb-0"><i class="fas fa-hdd me-2" style="color: var(--yellow-color);" aria-hidden="true"></i>Cadangan Data &amp; Lampiran</h2></div>
            <div class="card-body d-flex flex-column gap-3">
              <div class="row g-2">
                <div class="col-12 col-sm-6">
                  <button type="button" id="btn-download-sqlite" class="btn db-btn-outline w-100"><i class="fas fa-file-download me-1"></i>Download SQLite</button>
                </div>
                <div class="col-12 col-sm-6">
                  <label for="db-sqlite-restore-file" class="btn db-btn-outline w-100" title="Pulihkan database dari file .sqlite / .db"><i class="fas fa-file-upload me-1"></i>Restore SQLite</label>
                  <input type="file" id="db-sqlite-restore-file" class="d-none" accept=".sqlite,.db,.sqlite3">
                </div>
              </div>
              <div class="row g-2">
                <div class="col-12 col-sm-6">
                  <button type="button" id="btn-import-attachments" class="btn btn-sm db-btn-outline py-2 w-100" title="Lampiran gambar/PDF disimpan terpisah dari file .sqlite"><i class="fas fa-cloud-upload-alt me-1"></i>Impor Lampiran</button>
                  <input type="file" id="db-bulk-attachments" class="d-none" multiple accept="image/*,application/pdf">
                </div>
                <div class="col-12 col-sm-6">
                  <button type="button" id="btn-clear-att-cache" class="btn btn-sm db-btn-outline py-2 w-100"><i class="fas fa-broom me-1"></i>Bersihkan Cache (<span id="db-att-cache-count">0</span>)</button>
                </div>
              </div>
              ${
                isFileSystemAccessSupported()
                  ? `
              <div class="d-flex flex-column gap-2 pt-2 border-top">
                <div class="d-flex mb-2 justify-content-between align-items-center small">
                  <span class="text-muted">Penyimpanan Lokal</span>
                  <strong id="db-local-file-name" style="color: var(--black-color);">-</strong>
                </div>
                <div class="d-flex flex-wrap gap-2 w-100">
                  <button type="button" id="btn-connect-local" class="btn db-btn-outline btn-sm py-2 flex-fill">
                    <i class="fas fa-folder-open me-1"></i><span id="btn-connect-local-label">Hubungkan Lokal</span>
                  </button>
                  <button type="button" id="btn-disconnect-local-sqlite" class="btn btn-outline-secondary btn-sm py-2 d-none"><i class="fas fa-unlink me-1"></i>Putuskan</button>
                </div>
              </div>`
                  : ''
              }
              <div class="row g-2 pt-2 border-top">
                <div class="col-12 col-sm-6">
                  <button type="button" id="btn-reinitialize-sql" class="btn db-btn-danger btn-sm py-2 w-100" title="Ringkas transaksi menjadi Saldo Awal"><i class="fas fa-sync-alt me-1"></i>Reinitialize SQL</button>
                </div>
                <div class="col-12 col-sm-6">
                  <button type="button" id="btn-reset-onboarding" class="btn btn-outline-danger py-2 btn-sm w-100" title="Hapus data lokal di browser & mulai ulang aplikasi"><i class="fas fa-trash-alt me-1"></i>Clear App</button>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      <div class="d-flex justify-content-center align-items-center gap-3 mt-4 small">
        <a href="./privacy.html" class="text-decoration-none fw-semibold" style="color: var(--primary-color);">
          <i class="fas fa-shield-alt me-1"></i>Privasi
        </a>
        <span class="text-muted">&middot;</span>
        <a href="${APP_CONFIG.repo}" target="_blank" rel="noopener noreferrer" class="text-decoration-none fw-semibold" style="color: var(--primary-color);">
          <i class="fab fa-github me-1"></i>GitHub
        </a>
      </div>
    </div>`;
}

export async function mount(container, _params) {
  isMounted = true;
  rootContainer = container;
  if (!document.getElementById(STYLE_ID)) {
    const styleEl = document.createElement('style');
    styleEl.id = STYLE_ID;
    styleEl.textContent = DATABASES_CSS;
    document.head.appendChild(styleEl);
  }
  container.innerHTML = buildHtml();

  $('#btn-save-auth-relay')?.addEventListener('click', (e) =>
    runAction(
      e.currentTarget,
      async () => {
        const rawInput = ($('#db-auth-relay-url')?.value || '').trim();
        if (!rawInput) {
          setAuthRelayUrl('');
          const prevClientId = getGoogleClientId();
          setGoogleClientId('');
          if (prevClientId && prevClientId !== getGoogleClientId() && gdrive.isSignedIn()) {
            gdrive.signOut();
          }
          showAlert('URL MCP Server dihapus. Kembali menggunakan konfigurasi bawaan.', 'info');
          refreshSyncStatus();
          return;
        }

        if (/\s/.test(rawInput) || !/^https?:\/\//i.test(rawInput)) {
          showAlert('URL MCP Server tidak valid. Harus diawali https:// atau http:// tanpa spasi.', 'warning');
          return;
        }

        let val = '';
        try {
          const parsed = new URL(rawInput);
          if (!parsed.hostname || (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')) {
            throw new Error('Invalid URL');
          }
          val = `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '').replace(/\/mcp$/i, '');
        } catch {
          showAlert('Format URL MCP Server tidak valid. Contoh: https://arl-mcp.khadr.dev', 'warning');
          return;
        }

        const inputEl = $('#db-auth-relay-url');
        if (inputEl) inputEl.value = val;

        let syncedClientId = '';
        try {
          const resp = await fetch(`${val}/web-auth/config`, {
            signal: AbortSignal.timeout ? AbortSignal.timeout(5000) : undefined
          });
          if (resp.status === 401 || resp.status === 403) {
            showAlert(
              `MCP Server memblokir akses /web-auth/config (${resp.status}). Periksa kebijakan Cloudflare Access pada URL tersebut.`,
              'error'
            );
            return;
          }
          if (resp.ok) {
            const cfg = await resp.json().catch(() => null);
            syncedClientId = String(cfg?.googleClientId || '').trim();
          }
        } catch (err) {
          const reason =
            err?.name === 'TimeoutError'
              ? 'Waktu koneksi habis (timeout).'
              : 'Alamat tidak dapat dijangkau atau DNS tidak ditemukan.';
          showAlert(`Gagal menghubungi MCP Server (${val}). ${reason}`, 'error');
          return;
        }

        setAuthRelayUrl(val);
        if (syncedClientId) {
          const prevClientId = getGoogleClientId();
          setGoogleClientId(syncedClientId);
          if (prevClientId && prevClientId !== syncedClientId && gdrive.isSignedIn()) {
            gdrive.signOut();
          }
          showAlert('MCP Server terhubung & Google Client ID otomatis disinkronkan.', 'success');
        } else {
          showAlert('URL MCP Server disimpan.', 'success');
        }
        refreshSyncStatus();
        if (!isMounted) return;

        // Connect and sync right away instead of waiting for the next manual action.
        if (gdrive.isSignedIn()) {
          await handleDriveSync();
        } else if (await gdrive.trySilentRefresh({ syncAfter: true })) {
          if (isMounted) showAlert('Sesi Google Drive dipulihkan & tersinkronisasi.', 'success');
        } else if (
          await confirmDialog({
            title: 'Sambungkan Google Drive?',
            text: 'Masuk dengan Google sekarang agar data langsung tersinkronisasi melalui MCP Server.',
            icon: 'question',
            confirmButtonText: 'Masuk & Sync'
          })
        ) {
          const res = await signInGoogleWithProtection();
          if (!isMounted) return;
          if (res?.action === 'cancelled') showAlert('Sinkronisasi Google Drive dibatalkan.', 'info');
          else showAlert('Google Drive tersambung & tersinkronisasi.', 'success');
        }
      },
      'Gagal menyimpan URL MCP Server'
    )
  );
  $('#btn-drive-signin')?.addEventListener('click', (e) =>
    runAction(
      e.currentTarget,
      async () => {
        const res = await signInGoogleWithProtection();
        if (!isMounted) return;
        if (res?.action === 'cancelled') {
          showAlert('Sinkronisasi Google Drive dibatalkan.', 'info');
        } else if (res?.action === 'uploaded_local') {
          showAlert('Database lokal berhasil diunggah ke Google Drive.', 'success');
        } else {
          showAlert('Masuk & memuat database terbaru dari Google Drive.', 'success');
        }
      },
      'Gagal masuk Google Drive'
    )
  );
  $('#btn-drive-sync')?.addEventListener('click', (e) =>
    runAction(e.currentTarget, handleDriveSync, 'Gagal sinkronisasi Drive')
  );
  $('#btn-drive-signout')?.addEventListener('click', () => {
    gdrive.signOut();
    showAlert('Keluar dari Google Drive. Berjalan dalam Mode Lokal.', 'info');
    refreshSyncStatus();
  });
  $('#btn-copy-ai-prompt')?.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(WEBMCP_SYSTEM_PROMPT);
      showAlert('Prompt AI disalin. Tempel di Gemini Gem atau Claude Project.', 'success');
    } catch {
      showAlert('Gagal menyalin otomatis. Izinkan akses clipboard di browser.', 'warning');
    }
  });
  const refreshAttCacheUi = async () => {
    const countEl = $('#db-att-cache-count');
    if (!countEl) return;
    countEl.textContent = String(await gdrive.getLocalAttachmentCacheCount());
  };
  await refreshAttCacheUi();

  $('#btn-clear-att-cache')?.addEventListener('click', (e) =>
    runAction(
      e.currentTarget,
      async () => {
        const res = await gdrive.clearLocalAttachmentCache();
        if (!isMounted) return;
        if (res?.skipped) {
          showAlert('Hubungkan Google Drive dulu sebelum membersihkan cache lokal agar file tidak hilang.', 'warning');
          return;
        }
        await refreshAttCacheUi();
        showAlert(`Cache lampiran lokal dibersihkan (${res.deleted} file).`, 'success');
      },
      'Gagal membersihkan cache lampiran'
    )
  );

  $('#btn-import-attachments')?.addEventListener('click', () => {
    if (bulkImportState.active) return;
    $('#db-bulk-attachments')?.click();
  });

  $('#db-bulk-attachments')?.addEventListener('change', (e) => {
    const files = [...(e.target.files || [])];
    e.target.value = '';
    if (!files.length) return;
    void startBackgroundAttachmentImport(files, () => (isMounted ? refreshAttCacheUi() : Promise.resolve()));
  });

  $('#btn-drive-compact')?.addEventListener('click', (e) =>
    runAction(
      e.currentTarget,
      async () => {
        const res = await gdrive.compactSnapshot();
        if (!isMounted) return;
        if (res?.status === 'compacted')
          showAlert(`Snapshot dipadatkan (${res.deletedDeltas || 0} delta dihapus).`, 'success');
        else if (res?.status === 'saved') showAlert('Database disimpan sebagai snapshot awal.', 'success');
        else if (res?.status === 'offline') showAlert('Tidak dapat memadatkan snapshot saat offline.', 'warning');
        else showAlert('Snapshot sudah terbaru.', 'info');
      },
      'Gagal memadatkan snapshot'
    )
  );
  $('#btn-download-sqlite')?.addEventListener('click', (e) =>
    runAction(
      e.currentTarget,
      async () => {
        const bytes = await db.exportDb();
        if (!isMounted) return;
        downloadBlob(new Blob([bytes], { type: 'application/x-sqlite3' }), `aruslog_backup_${formatStamp()}.sqlite`);
        showAlert('Backup SQLite berhasil diunduh.', 'success');
      },
      'Gagal mengunduh SQLite'
    )
  );
  $('#db-sqlite-restore-file')?.addEventListener('change', handleRestoreSqlite);
  const refreshLocalFileUi = async () => {
    const nameEl = $('#db-local-file-name');
    const disBtn = $('#btn-disconnect-local-sqlite');
    const primaryLabelEl = $('#btn-connect-local-label');
    if (!nameEl) return;
    const info = await getConnectedLocalFile();
    if (!isMounted) return;
    nameEl.textContent = info?.name ? `${info.kind === 'directory' ? 'Folder' : 'File'}: ${info.name}` : 'Tidak ada';
    if (primaryLabelEl) {
      primaryLabelEl.textContent = info?.name ? 'Ganti Lokasi Lokal' : 'Hubungkan Lokal';
    }
    disBtn?.classList.toggle('d-none', !info);
  };

  $('#btn-connect-local')?.addEventListener('click', (e) => {
    const btnEl = e.currentTarget;
    runAction(
      btnEl,
      async () => {
        let mode = 'file';
        if (isDirectoryPickerSupported() && window.Swal?.fire) {
          const choice = await window.Swal.fire({
            title: 'Penyimpanan Lokal',
            html: '<div class="text-start small"><strong>Folder Lokal (Disarankan):</strong> Simpan <code>aruslog.sqlite</code> + lampiran dalam satu folder.<br><br><strong>File .sqlite:</strong> Hubungkan satu file database saja (lampiran tetap di browser).</div>',
            icon: 'question',
            showDenyButton: true,
            showCancelButton: true,
            confirmButtonText: 'Pilih Folder',
            denyButtonText: 'Pilih File .sqlite',
            cancelButtonText: 'Batal',
            confirmButtonColor: '#04a5e5',
            denyButtonColor: '#6c757d'
          });
          if (choice.isConfirmed) mode = 'folder';
          else if (choice.isDenied) mode = 'file';
          else return;
        }

        const isFolder = mode === 'folder';
        const decision = await guardLocalImportWhileSignedIn(isFolder ? 'folder lokal' : 'file SQLite lokal');
        if (decision === 'cancel' || !isMounted) return;
        const res = isFolder ? await connectLocalDirectory() : await connectLocalSqliteFile();
        if (!isMounted) return;
        if (decision === 'overwrite_drive') {
          await gdrive.saveToDrive({ force: true });
        }
        await refreshLocalFileUi();
        window.dispatchEvent(new CustomEvent('aruslog:db-updated'));
        showAlert(
          isFolder
            ? `Terhubung ke folder ${res.name} (SQLite & lampiran tersimpan bersama).`
            : `Terhubung langsung ke ${res.name} (auto-save aktif).`,
          'success'
        );
      },
      'Gagal menghubungkan penyimpanan lokal'
    );
  });
  $('#btn-disconnect-local-sqlite')?.addEventListener('click', async () => {
    await disconnectLocalFile();
    await refreshLocalFileUi();
    showAlert('Koneksi penyimpanan lokal diputuskan.', 'info');
  });
  await refreshLocalFileUi();
  $('#btn-reinitialize-sql')?.addEventListener('click', (e) =>
    runAction(
      e.currentTarget,
      async () => {
        const ok = await confirmDialog({
          title: 'Reinitialize Database?',
          text: 'Semua riwayat transaksi akan diringkas menjadi Saldo Awal per rekening. Tindakan ini tidak dapat dibatalkan!',
          confirmButtonText: 'Ya, Reinitialize',
          confirmButtonColor: '#d20f39'
        });
        if (!ok || !isMounted) return;
        await transaksiModel.reinitialize();
        if (!isMounted) return;
        window.dispatchEvent(new CustomEvent('aruslog:db-updated'));
        showAlert('Database berhasil di-reinitialize dengan Saldo Awal terbaru.', 'success');
      },
      'Gagal melakukan reinitialize'
    )
  );
  $('#btn-reset-onboarding')?.addEventListener('click', (e) =>
    runAction(
      e.currentTarget,
      async () => {
        const ok = await confirmDialog({
          title: 'Clear App & Reset Penyimpanan?',
          text: 'Semua data lokal di browser (database, koneksi file lokal, dan pengaturan sesi) akan dihapus untuk memulai ulang. Data di Google Drive & file lokal asli Anda tidak ikut terhapus.',
          icon: 'warning',
          confirmButtonText: 'Ya, Clear App'
        });
        if (!ok || !isMounted) return;
        await disconnectLocalFile().catch(() => {});
        if (gdrive.isSignedIn()) {
          gdrive.signOut();
        }
        await db.transaction([
          { sql: 'DELETE FROM TRANSAKSI' },
          { sql: 'DELETE FROM REKENING' },
          { sql: 'DELETE FROM WISHLIST' },
          { sql: 'DELETE FROM PENGATURAN' }
        ]);
        localStorage.removeItem('aruslog_storage_mode');
        localStorage.removeItem('aruslog_onboarded');
        sessionStorage.clear();
        sessionStorage.setItem('aruslog_force_onboarding', '1');
        sessionStorage.setItem('aruslog_animate_onboarding', '1');
        showAlert('Data aplikasi di browser berhasil dibersihkan. Silakan pilih penyimpanan.', 'success');
        window.location.hash = '#/onboarding';
      },
      'Gagal membersihkan data aplikasi'
    )
  );

  syncImportButtonUi();
  dbUpdatedHandler = () => refreshSyncStatus();
  window.addEventListener('aruslog:db-updated', dbUpdatedHandler);
  await refreshSyncStatus();
}

export function unmount() {
  isMounted = false;
  if (dbUpdatedHandler) {
    window.removeEventListener('aruslog:db-updated', dbUpdatedHandler);
    dbUpdatedHandler = null;
  }
  if (rootContainer) {
    rootContainer.innerHTML = '';
    rootContainer = null;
  }
}
