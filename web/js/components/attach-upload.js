import * as transaksiModel from '../models/transaksi.js';
import { uploadAttachment } from '../sync/gdrive.js';
import { escapeHtml, showAlert } from '../utils.js';

/** TRANSAKSI.attachment value → file names ('uploading' = still waiting for a receipt). */
export function parseAttachmentList(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw.filter((x) => x && x !== 'uploading').map(String);
  const str = String(raw).trim();
  if (!str || str === 'uploading') return [];
  if (str.startsWith('[')) {
    try {
      const parsed = JSON.parse(str);
      if (Array.isArray(parsed)) return parsed.filter((x) => x && x !== 'uploading').map(String);
    } catch {
      // Fallback to single filename string
    }
  }
  return [str];
}

function generateAttachmentFilename(originalName) {
  const cleaned =
    String(originalName || 'file')
      .trim()
      .replace(/[^a-zA-Z0-9._-]/g, '_') || 'file';
  return `${Date.now()}_${Math.random().toString(36).slice(2, 7)}_${cleaned}`;
}

/**
 * Upload files and append them to a transaction's attachments (replacing the 'uploading' marker).
 * @returns {Promise<string[]>} the full attachment list after the update
 */
export async function attachFilesToTransaksi(txId, files) {
  const uploaded = [];
  for (const file of files) {
    uploaded.push(await uploadAttachment(generateAttachmentFilename(file.name), file));
  }
  const tx = await transaksiModel.getById(txId);
  if (!tx) throw new Error(`Transaksi #${txId} tidak ditemukan.`);
  const merged = [...parseAttachmentList(tx.attachment), ...uploaded];
  await transaksiModel.updateTransaksi(tx.id, {
    attachment: merged.length === 0 ? null : merged.length === 1 ? merged[0] : JSON.stringify(merged)
  });
  window.dispatchEvent(new CustomEvent('aruslog:db-updated', { detail: { source: 'attachment', id: tx.id } }));
  return merged;
}

/**
 * In-app "Perlu struk" card for rows the in-app AI just recorded with attachment: true.
 * A tool call is not a user gesture, so the picker opens from the user's tap on "Unggah".
 * @param {Array<{ id: number, barang: string }>} rows
 */
export function showUploadPrompt(rows) {
  if (!rows?.length) return;
  document.getElementById('attach-prompt')?.remove();

  const card = document.createElement('div');
  card.id = 'attach-prompt';
  card.className = 'card shadow border-0 rounded-4 p-3';
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-label', 'Perlu struk');
  card.style.cssText =
    'position:fixed;left:50%;transform:translateX(-50%);bottom:calc(max(18dvh,150px) + 0.5rem);z-index:1080;width:min(92vw,400px);';
  card.innerHTML = /*html*/ `
    <div class="fw-semibold mb-2"><i class="fas fa-paperclip me-1" aria-hidden="true"></i>Perlu struk</div>
    ${rows
      .map(
        (r) => /*html*/ `
      <div class="d-flex align-items-center justify-content-between gap-2 py-1" data-row="${escapeHtml(r.id)}">
        <span class="text-truncate">${escapeHtml(r.barang || '')}</span>
        <input type="file" class="d-none" id="attach-in-${escapeHtml(r.id)}" accept="image/*,application/pdf" multiple />
        <label for="attach-in-${escapeHtml(r.id)}" class="btn btn-sm btn-primary flex-shrink-0 mb-0">Unggah</label>
      </div>`
      )
      .join('')}
    <button type="button" class="btn btn-sm btn-outline-secondary w-100 mt-2" data-close>Nanti</button>
  `;
  document.body.appendChild(card);

  const closeIfDone = () => {
    if (!card.querySelector('label[for^="attach-in-"]')) card.remove();
  };
  card.querySelector('[data-close]').addEventListener('click', () => card.remove());
  card.querySelectorAll('input[type=file]').forEach((input) => {
    input.addEventListener('change', async () => {
      const files = Array.from(input.files || []);
      if (files.length === 0) return;
      const rowEl = input.closest('[data-row]');
      const label = rowEl.querySelector('label');
      label.classList.add('disabled');
      label.innerHTML = '<span class="spinner-border spinner-border-sm"></span>';
      try {
        await attachFilesToTransaksi(rowEl.dataset.row, files);
        label.replaceWith(Object.assign(document.createElement('span'), { className: 'text-success', textContent: '✓' }));
        setTimeout(closeIfDone, 800);
      } catch (err) {
        label.classList.remove('disabled');
        label.textContent = 'Unggah';
        input.value = '';
        showAlert(err?.message || 'Gagal mengunggah lampiran.', 'danger');
      }
    });
  });
}
