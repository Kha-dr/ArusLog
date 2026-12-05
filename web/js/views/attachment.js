import { escapeHtml, formatRecordId } from '../utils.js';
import * as transaksiModel from '../models/transaksi.js';
import * as gdrive from '../sync/gdrive.js';
import { attachFilesToTransaksi, parseAttachmentList } from '../components/attach-upload.js';

export const title = 'Unggah Lampiran';

let abortController = null;

function renderErrorCard(container, message) {
  container.innerHTML = /*html*/ `
    <div class="container d-flex align-items-center justify-content-center py-5">
      <div class="card shadow border-0 p-4 rounded-4" style="max-width: 420px; width: 100%;">
        <div class="card-body text-center">
          <div class="text-danger mb-3">
            <i class="fas fa-exclamation-circle fa-3x"></i>
          </div>
          <h1 class="h4 card-title fw-bold mb-3">Gagal</h1>
          <div class="alert alert-danger py-2 px-3 small mb-3 text-start">
            <i class="fas fa-exclamation-triangle me-1"></i> ${escapeHtml(message)}
          </div>
          <a href="#/transactions" class="btn btn-outline-secondary btn-sm w-100 mt-2">Buka ArusLog</a>
        </div>
      </div>
    </div>
  `;
}

export async function mount(container, params = new URLSearchParams()) {
  if (abortController) abortController.abort();
  abortController = new AbortController();
  const { signal } = abortController;

  const rawId = params?.get('id');
  const txId = rawId ? String(rawId).trim() : '';
  if (!txId) {
    renderErrorCard(container, 'ID transaksi tidak ditemukan.');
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
    renderErrorCard(
      container,
      gdrive.isSignedIn()
        ? `Transaksi #${txId} tidak ditemukan.`
        : `Transaksi #${txId} belum ada di perangkat ini. Masuk Google Drive dulu agar data tersinkron.`
    );
    return;
  }
  const existingFiles = parseAttachmentList(tx.attachment);

  const formattedId = formatRecordId(tx.id);

  container.innerHTML = /*html*/ `
    <div class="container d-flex align-items-center justify-content-center py-5">
      <div class="card shadow border-0 p-4 rounded-4" style="max-width: 420px; width: 100%;">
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
            <a href="#/transactions?id=${encodeURIComponent(tx.id)}" class="btn btn-primary w-100">Lihat Transaksi</a>
            <a href="#/transactions" class="btn btn-outline-secondary btn-sm w-100 mt-2">Buka ArusLog</a>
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
  if (abortController) {
    abortController.abort();
    abortController = null;
  }
}
