import { escapeHtml, formatRecordId } from '../utils.js';
import * as transaksiModel from '../models/transaksi.js';
import * as gdrive from '../sync/gdrive.js';
import { signInGoogleWithProtection } from '../sync/guard.js';
import { attachFilesToTransaksi, parseAttachmentList } from '../components/attach-upload.js';

export const title = 'Unggah Lampiran';

let abortController = null;
let autoCloseTimers = [];

function clearAutoCloseTimers() {
  for (const id of autoCloseTimers) clearTimeout(id);
  autoCloseTimers = [];
}

function closeWindow() {
  window.open('', '_self', '');
  window.close();
}

function scheduleAutoClose(container, delayMs, { signal } = {}) {
  clearAutoCloseTimers();
  autoCloseTimers.push(
    setTimeout(() => {
      if (!signal?.aborted) closeWindow();
    }, delayMs),
    setTimeout(() => {
      if (signal?.aborted) return;
      container.querySelectorAll('.close-hint').forEach((el) => {
        el.style.display = 'block';
      });
    }, 1500)
  );
}

function renderErrorCard(container, message, { signal, autoClose = true, showSignIn = false, onSignedIn } = {}) {
  container.innerHTML = /*html*/ `
    <div class="container d-flex align-items-center justify-content-center min-vh-100 py-4">
      <div class="card shadow border-0 p-4 rounded-4" style="max-width: 400px; width: 100%;">
        <div class="card-body text-center">
          <div class="text-danger mb-3">
            <i class="fas fa-exclamation-circle fa-3x"></i>
          </div>
          <h1 class="h4 card-title fw-bold mb-3">Gagal</h1>
          <div class="alert alert-danger py-2 px-3 small mb-3 text-start">
            <i class="fas fa-exclamation-triangle me-1"></i> ${escapeHtml(message)}
          </div>
          ${
            showSignIn
              ? /*html*/ `<button type="button" id="btn-attach-signin" class="btn btn-primary w-100 mb-2">
                  <i class="fab fa-google me-1"></i> Masuk Google Drive
                </button>`
              : ''
          }
          <button type="button" id="btn-attach-close" class="btn btn-danger w-100">Tutup Halaman</button>
          <a href="#/transactions" class="btn btn-outline-secondary btn-sm w-100 mt-2">Buka ArusLog</a>
          <small class="text-muted mt-2 close-hint" style="font-size: 0.75rem; display: none;">
            Jika tab tidak tertutup otomatis, silakan tutup secara manual.
          </small>
        </div>
      </div>
    </div>
  `;

  container.querySelector('#btn-attach-close')?.addEventListener('click', closeWindow, { signal });

  if (showSignIn && typeof onSignedIn === 'function') {
    const signInBtn = container.querySelector('#btn-attach-signin');
    signInBtn?.addEventListener(
      'click',
      async () => {
        signInBtn.disabled = true;
        signInBtn.innerHTML = '<span class="spinner-border spinner-border-sm me-1"></span> Menghubungkan...';
        try {
          const res = await signInGoogleWithProtection();
          if (res?.action !== 'cancelled' && !signal?.aborted) {
            await onSignedIn();
          }
        } catch {
          if (!signal?.aborted) {
            signInBtn.disabled = false;
            signInBtn.innerHTML = '<i class="fab fa-google me-1"></i> Masuk Google Drive';
          }
        }
      },
      { signal }
    );
  } else if (autoClose) {
    scheduleAutoClose(container, 3000, { signal });
  }
}

export async function mount(container, params = new URLSearchParams()) {
  if (abortController) abortController.abort();
  clearAutoCloseTimers();
  abortController = new AbortController();
  const { signal } = abortController;

  const rawId = params?.get('id');
  const txId = rawId ? String(rawId).trim() : '';
  if (!txId) {
    renderErrorCard(container, 'ID transaksi tidak ditemukan.', { signal });
    return;
  }

  let tx = await transaksiModel.getById(txId);
  // Opened from an MCP link before this device synced: pull from Drive, then look again.
  if (!tx && gdrive.isSignedIn()) {
    await gdrive.syncNow().catch(() => {});
    tx = await transaksiModel.getById(txId);
  }
  if (signal.aborted) return;

  if (!tx) {
    const signedIn = gdrive.isSignedIn();
    renderErrorCard(
      container,
      signedIn
        ? `Transaksi #${txId} tidak ditemukan.`
        : `Transaksi #${txId} belum ada di perangkat ini. Masuk Google Drive dulu agar data tersinkron.`,
      {
        signal,
        autoClose: signedIn,
        showSignIn: !signedIn && gdrive.isConfigured(),
        onSignedIn: () => mount(container, params)
      }
    );
    return;
  }
  const existingFiles = parseAttachmentList(tx.attachment);

  const formattedId = formatRecordId(tx.id);

  container.innerHTML = /*html*/ `
    <div class="container d-flex align-items-center justify-content-center min-vh-100 py-4">
      <div class="card shadow border-0 p-4 rounded-4" style="max-width: 400px; width: 100%;">
        <div class="card-body text-center">
          <div id="upload-section">
            <div class="text-primary mb-3">
              <i class="fas fa-file-upload fa-3x"></i>
            </div>
            <h1 class="h4 card-title fw-bold mb-2">Unggah Lampiran</h1>
            <p class="text-secondary small mb-4">Transaksi #${escapeHtml(formattedId)} &bull; ${escapeHtml(tx.barang || '')}</p>

            <div id="upload-alert" class="alert alert-danger py-2 px-3 small mb-3 text-start d-none"></div>
            ${
              existingFiles.length
                ? /*html*/ `<div class="alert alert-warning py-2 px-3 small mb-3 text-start">
                    <i class="fas fa-exclamation-triangle me-1"></i> Lampiran sudah diunggah (${existingFiles.length} file):
                    <div class="text-break mt-1">${existingFiles.map((f) => escapeHtml(f)).join('<br>')}</div>
                  </div>`
                : ''
            }

            <form id="upload-form">
              <input type="file" class="form-control d-none" accept="image/*,application/pdf" id="attachment" multiple />
              <label for="attachment" class="btn btn-primary w-100" id="select-btn">
                <i class="fas fa-images me-1"></i> ${existingFiles.length ? 'Tambah lagi' : 'Pilih &amp; Unggah File'}
              </label>
            </form>
            <a href="#/transactions?id=${encodeURIComponent(tx.id)}" class="btn btn-outline-secondary btn-sm w-100 mt-3">${existingFiles.length ? 'Lihat Transaksi' : 'Kembali'}</a>
          </div>

          <div id="success-section" class="d-none">
            <div class="text-success mb-3">
              <i class="fas fa-check-circle fa-3x"></i>
            </div>
            <h1 class="h4 card-title fw-bold mb-3">Upload Berhasil!</h1>
            <div class="alert alert-success py-2 px-3 small mb-3 text-start">
              <i class="fas fa-info-circle me-1"></i> Lampiran tersimpan untuk Transaksi #${escapeHtml(formattedId)}.
            </div>
            <div id="offline-note" class="alert alert-secondary py-2 px-3 small mb-3 text-start d-none">
              Tersimpan di perangkat, akan diunggah ke Drive saat online.
            </div>
            <button type="button" id="btn-attach-success-close" class="btn btn-primary w-100">Tutup Halaman</button>
            <a href="#/transactions?id=${encodeURIComponent(tx.id)}" class="btn btn-outline-secondary btn-sm w-100 mt-2">Lihat Transaksi</a>
            <a href="#/transactions" class="btn btn-outline-secondary btn-sm w-100 mt-2">Buka ArusLog</a>
            <small class="text-muted mt-2 close-hint" style="font-size: 0.75rem; display: none;">
              Jika tab tidak tertutup otomatis, silakan tutup secara manual.
            </small>
          </div>
        </div>
      </div>
    </div>
  `;

  const fileInput = container.querySelector('#attachment');
  const selectBtn = container.querySelector('#select-btn');
  const uploadAlert = container.querySelector('#upload-alert');
  const uploadSection = container.querySelector('#upload-section');
  const successSection = container.querySelector('#success-section');
  const offlineNote = container.querySelector('#offline-note');

  container.querySelector('#btn-attach-success-close')?.addEventListener('click', closeWindow, { signal });

  fileInput?.addEventListener(
    'change',
    async () => {
      const files = Array.from(fileInput.files || []);
      if (files.length === 0) return;

      const originalBtnHtml = selectBtn.innerHTML;
      selectBtn.innerHTML = /*html*/ `<span class="spinner-border spinner-border-sm me-1"></span> Mengunggah ${files.length} file...`;
      selectBtn.classList.add('disabled');
      uploadAlert?.classList.add('d-none');

      try {
        await attachFilesToTransaksi(tx.id, files);
        if (offlineNote) offlineNote.classList.toggle('d-none', gdrive.getPendingAttachmentCount() === 0);
        if (signal.aborted) return;
        uploadSection?.classList.add('d-none');
        successSection?.classList.remove('d-none');
        scheduleAutoClose(container, 1500, { signal });
      } catch (err) {
        if (signal.aborted) return;
        selectBtn.innerHTML = originalBtnHtml;
        selectBtn.classList.remove('disabled');
        fileInput.value = '';
        if (uploadAlert) {
          uploadAlert.textContent = err?.message || 'Terjadi kesalahan saat upload.';
          uploadAlert.classList.remove('d-none');
        }
      }
    },
    { signal }
  );
}

export function unmount() {
  clearAutoCloseTimers();
  if (abortController) {
    abortController.abort();
    abortController = null;
  }
}
