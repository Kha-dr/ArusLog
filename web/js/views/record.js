import { JENIS_TRANSAKSI } from '../config.js';
import {
  escapeHtml,
  formatID,
  parseIDNumber,
  formatDBDate,
  showAlert,
  ensureSlimSelect,
  ensurePdfJs,
  formatRecordId
} from '../utils.js';
import * as transaksiModel from '../models/transaksi.js';
import * as rekeningModel from '../models/rekening.js';
import { uploadAttachment } from '../sync/gdrive.js';
import { setVoiceCallback, consumePendingVoiceData } from '../components/voice.js';

export const title = 'Catat Transaksi';

const SHARE_CACHE_NAME = 'shared-files';
const SHARE_CACHE_KEY = './pwa-share-handle';

let abortController = null;
let flatpickrInstance = null;
let slimSelectInstances = [];
let objectUrls = [];
let mediaCleanup = null;

function parseAttachmentList(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw.filter((x) => x && x !== 'uploading').map(String);
  const str = String(raw).trim();
  if (!str || str === 'uploading') return [];
  if (str.startsWith('[')) {
    try {
      const parsed = JSON.parse(str);
      if (Array.isArray(parsed)) {
        return parsed.filter((x) => x && x !== 'uploading').map(String);
      }
    } catch {
      // Fallback to treating as single filename string
    }
  }
  return [str];
}

function sanitizeFilename(name) {
  const cleaned = String(name || 'file')
    .trim()
    .replace(/[^a-zA-Z0-9._-]/g, '_');
  return cleaned || 'file';
}

function generateAttachmentFilename(originalName) {
  const ts = Date.now();
  const rand = Math.random().toString(36).slice(2, 7);
  return `${ts}_${rand}_${sanitizeFilename(originalName)}`;
}

function destroySlimSelects() {
  for (const ss of slimSelectInstances) {
    try {
      ss.destroy();
    } catch {
      // Ignore SlimSelect destroy errors
    }
  }
  slimSelectInstances = [];
}

function cleanupResources() {
  setVoiceCallback(null);

  if (mediaCleanup) {
    try {
      mediaCleanup();
    } catch {
      // Ignore cleanup errors
    }
    mediaCleanup = null;
  }

  if (abortController) {
    abortController.abort();
    abortController = null;
  }

  destroySlimSelects();

  if (flatpickrInstance) {
    try {
      flatpickrInstance.destroy();
    } catch {
      // Ignore destroy errors
    }
    flatpickrInstance = null;
  }

  for (const url of objectUrls) {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // Ignore revoke errors
    }
  }
  objectUrls = [];
}

async function readSharedFileFromCache() {
  if (typeof caches === 'undefined') return null;
  try {
    const cache = await caches.open(SHARE_CACHE_NAME);
    const response = await cache.match(SHARE_CACHE_KEY);
    if (!response) return null;

    const blob = await response.blob();
    const filename = response.headers.get('File-name') || 'shared-file';
    const contentType = response.headers.get('Content-Type') || blob.type || 'application/octet-stream';
    const file = new File([blob], filename, { type: contentType });

    await cache.delete(SHARE_CACHE_KEY);
    return file;
  } catch (err) {
    console.warn('Gagal membaca file dari Share Target cache:', err);
    return null;
  }
}

function rekeningSelectFormater(d) {
  const hartaIcon = d.harta ? '<small class="text-warning fas fa-coins"></small>' : '';
  const saldoHtml = d.isAsing
    ? `${escapeHtml(Number(d.saldo_asing ?? 0).toLocaleString('id-ID'))},- ${escapeHtml(d.nominal_asing || '')}`
    : `Rp. ${escapeHtml(Number(d.saldo ?? 0).toLocaleString('id-ID'))},-`;
  return {
    text: String(d.nama || ''),
    value: String(d.id),
    html: /*html*/ `<span class="d-flex justify-content-between w-100 me-2"><b>${hartaIcon}&nbsp;${escapeHtml(String(d.nama || '').toUpperCase())}</b><span>${saldoHtml}</span></span>`
  };
}

function debouncePromise(fn, delay = 400) {
  let timer = null;
  return (...args) => {
    clearTimeout(timer);
    return new Promise((resolve, reject) => {
      timer = setTimeout(() => {
        Promise.resolve(fn(...args))
          .then(resolve)
          .catch(reject);
      }, delay);
    });
  };
}

export async function mount(container, params = new URLSearchParams()) {
  cleanupResources();
  abortController = new AbortController();
  const { signal } = abortController;

  const editIdRaw = params?.get('id');
  const editId = editIdRaw ? String(editIdRaw).trim() : null;
  const sellHartaId = !editId && params?.get('sell_harta') ? String(params.get('sell_harta')).trim() : null;

  const [accounts, kelompokRows, existingTx, sellHartaTx, sellHartaSoldQty, sharedFile] = await Promise.all([
    rekeningModel.getAll(),
    transaksiModel.getKelompok(),
    editId ? transaksiModel.getById(editId) : Promise.resolve(null),
    sellHartaId ? transaksiModel.getById(sellHartaId) : Promise.resolve(null),
    sellHartaId ? transaksiModel.getHartaSoldQty(sellHartaId) : Promise.resolve(0),
    readSharedFileFromCache()
  ]);

  if (signal.aborted) return;

  if (editId && !existingTx) {
    showAlert(`Transaksi #${editId} tidak ditemukan.`, 'warning');
  }
  if (sellHartaId && (!sellHartaTx || !sellHartaTx.harta || sellHartaTx.jenis_transaksi !== 'Pemasukan')) {
    showAlert(`Aset harta #${sellHartaId} tidak ditemukan atau tidak valid.`, 'warning');
  }

  const isEdit = Boolean(existingTx);
  const isSellHarta = Boolean(
    !isEdit && sellHartaTx && sellHartaTx.harta && sellHartaTx.jenis_transaksi === 'Pemasukan'
  );
  const sellHartaSisaQty = isSellHarta ? Math.max(0, (Number(sellHartaTx.kuantitas) || 1) - sellHartaSoldQty) : 0;
  const sellHartaBookUnitNow = isSellHarta
    ? (() => {
        const months = Math.max(
          0,
          Math.floor((Date.now() - new Date(sellHartaTx.tanggal).getTime()) / (30.44 * 86400000))
        );
        return Math.max(1, (Number(sellHartaTx.nominal) || 0) - (Number(sellHartaTx.penyusutan_bunga) || 0) * months);
      })()
    : 0;

  let initialRelatedTx = isSellHarta ? sellHartaTx : null;
  if (existingTx?.relasi_transaksi) {
    initialRelatedTx = await transaksiModel.getById(existingTx.relasi_transaksi);
    if (signal.aborted) return;
  }

  const activeAccounts = accounts.filter(
    (a) =>
      a.aktif ||
      (existingTx &&
        (String(a.id) === String(existingTx.rekening_sumber) || String(a.id) === String(existingTx.rekening_masuk))) ||
      (isSellHarta && String(a.id) === String(sellHartaTx.rekening_masuk))
  );
  const hartaAccounts = activeAccounts.filter((a) => a.harta);
  const accountMap = new Map(accounts.map((a) => [String(a.id), a]));
  const kelompokNames = [...new Set(kelompokRows.map((k) => k.kelompok).filter(Boolean))];

  const defaultJenis = isSellHarta
    ? 'Pemasukan'
    : existingTx?.jenis_transaksi && JENIS_TRANSAKSI.includes(existingTx.jenis_transaksi)
      ? existingTx.jenis_transaksi
      : params?.get('jenis_transaksi') && JENIS_TRANSAKSI.includes(params.get('jenis_transaksi'))
        ? params.get('jenis_transaksi')
        : JENIS_TRANSAKSI[0];

  const defaultTanggal = existingTx?.tanggal || formatDBDate(new Date());
  const rawNominalPrefill = isSellHarta ? sellHartaBookUnitNow : (existingTx?.nominal ?? params?.get('nominal'));
  const defaultNominal =
    rawNominalPrefill !== undefined && rawNominalPrefill !== null && rawNominalPrefill !== ''
      ? formatID(String(rawNominalPrefill).replace('.', ','))
      : '';
  const defaultNominalAsing =
    existingTx?.nominal_asing !== undefined &&
    existingTx?.nominal_asing !== null &&
    Number(existingTx.nominal_asing) !== 0
      ? formatID(String(existingTx.nominal_asing).replace('.', ','))
      : '';
  const defaultKuantitas = isSellHarta ? sellHartaSisaQty || 1 : (existingTx?.kuantitas ?? 1);
  const defaultPenyusutan =
    existingTx?.penyusutan_bunga !== undefined && existingTx?.penyusutan_bunga !== null
      ? formatID(String(existingTx.penyusutan_bunga).replace('.', ','))
      : '';

  const existingAttachments = parseAttachmentList(existingTx?.attachment);
  let pendingFiles = [];
  if (sharedFile) {
    pendingFiles = [sharedFile];
  }

  container.innerHTML = /*html*/ `
    <div class="container py-2">
      ${
        isEdit || isSellHarta
          ? `
        <div class="d-flex justify-content-between align-items-center mb-2">
          <span class="badge text-bg-primary-subtle text-primary border border-primary-subtle px-3 py-2">
            <i class="fas ${isSellHarta ? 'fa-hand-holding-dollar' : 'fa-pen-to-square'} me-1"></i>${isSellHarta ? `Jual Aset Harta #${escapeHtml(formatRecordId(sellHartaTx.id))} (Sisa ${sellHartaSisaQty} Qty)` : `Edit Transaksi #${escapeHtml(formatRecordId(existingTx.id))}`}
          </span>
          <a href="#/transactions" class="btn btn-sm btn-outline-secondary rounded-pill">
            <i class="fas fa-arrow-left me-1"></i>Kembali
          </a>
        </div>
      `
          : ''
      }
      <form id="form" method="post" class="row" enctype="multipart/form-data" novalidate>
        <div class="col-lg-8" id="main-group">
          <div class="form-group center-input">
            <label>Jenis Transaksi</label>
            <select class="form-control" id="jenis_transaksi" placeholder="Jenis Transaksi" name="jenis_transaksi" required>
              <option value="" class="hide" data-placeholder="true" readonly="true">Jenis Transaksi</option>
              ${JENIS_TRANSAKSI.map((x) => `<option value="${escapeHtml(x)}">${escapeHtml(x)}</option>`).join('')}
            </select>
          </div>
          <div class="form-group position-relative">
            <label>Barang / Judul</label>
            <input type="text" class="form-control" placeholder="Barang / Judul" name="barang" autocomplete="off" required value="${escapeHtml(isSellHarta ? sellHartaTx.barang || '' : existingTx?.barang || params?.get('barang') || '')}">
            <div id="barang-suggest-list" class="list-group shadow position-absolute start-0 end-0 d-none" style="z-index: 1040; top: 100%; max-height: 260px; overflow-y: auto; border-radius: 0.95rem;"></div>
          </div>
          <div class="row g-2">
            <div class="col-8">
              <div class="form-group">
                <label>Nominal</label>
                <div class="input-group">
                  <span class="input-group-text">Rp.</span>
                  <input type="text" class="form-control input-text-lg" placeholder="Nominal" name="nominal" inputmode="numeric" id="nominal" required value="${escapeHtml(defaultNominal)}">
                </div>
              </div>
            </div>
            <div class="col-4">
              <div class="form-group">
                <label>Kuantitas</label>
                <input type="number" step="any" class="form-control input-text-lg" placeholder="Kuantitas" name="kuantitas" inputmode="numeric" id="kuantitas" min="0.0001" value="${escapeHtml(defaultKuantitas)}" required>
              </div>
            </div>
          </div>
          <div class="form-group">
            <label>Nominal Asing</label>
            <div class="input-group">
              <input type="text" class="form-control input-text-lg hide-group" placeholder="Nominal Asing" name="nominal_asing" inputmode="numeric" id="nominal_asing" disabled="true" value="${escapeHtml(defaultNominalAsing)}">
              <span class="input-group-text" id="nominalasing">Rp.</span>
            </div>
          </div>
          <div class="form-group center-input">
            <label>Rekening Sumber</label>
            <select class="form-control hide-group" id="rekening_sumber" placeholder="Rekening Sumber" name="rekening_sumber" required disabled="true">
              <option class="hide" value="" data-placeholder="true" readonly="true">Rekening Sumber</option>
            </select>
            <div class="d-flex justify-content-between font-weight-bold">
              <span class="info" id="rekening_sumber_akhir"></span>
            </div>
          </div>
          <div class="form-group center-input">
            <label>Rekening Masuk</label>
            <select class="form-control hide-group" id="rekening_masuk" placeholder="Rekening Masuk" name="rekening_masuk" required disabled="true">
              <option class="hide" value="" data-placeholder="true" readonly="true">Rekening Masuk</option>
            </select>
            <div class="d-flex justify-content-between font-weight-bold">
              <span class="info" id="rekening_masuk_akhir"></span>
            </div>
          </div>
          <div class="form-group">
            <label>Kelompok Transaksi</label>
            <select class="form-control" id="kelompok" placeholder="Kelompok Transaksi" name="kelompok">
              <option class="hide" value="" data-placeholder="true" readonly="true">Kelompok Transaksi</option>
              ${kelompokNames.map((k) => `<option value="${escapeHtml(k)}">${escapeHtml(k)}</option>`).join('')}
            </select>
          </div>
          <div class="form-group">
            <label>Total Transaksi</label>
            <div class="input-group">
              <span class="input-group-text">Rp.</span>
              <input type="text" class="form-control input-text-lg" name="total" placeholder="Total Transaksi" inputmode="numeric" id="total" tabindex="-1" readonly>
            </div>
          </div>
          <div class="form-group">
            <label>Total Transaksi Asing</label>
            <div class="input-group">
              <input type="text" class="form-control input-text-lg hide-group" name="total_asing" placeholder="Total Transaksi" inputmode="numeric" id="total_asing" tabindex="-1" readonly disabled="true">
              <span class="input-group-text" id="totalasing">Rp.</span>
            </div>
          </div>
          ${
            !isEdit
              ? `
            <div id="pair-hutang-box" class="border border-primary-subtle rounded-3 p-3 mb-3 d-none">
              <div class="small text-secondary mb-2">
                <i class="fas fa-info-circle text-primary me-1"></i>Bayar tagihan CC / pokok cicilan pakai Pindah Buku agar tidak double-counting.
              </div>
              <label class="small text-secondary mb-1" for="pair_hutang_bunga">+ Bunga / Biaya Admin (opsional)</label>
              <div class="input-group input-group-sm">
                <span class="input-group-text">Rp.</span>
                <input type="text" id="pair_hutang_bunga" class="form-control" placeholder="0" inputmode="numeric">
              </div>
            </div>
          `
              : ''
          }
        </div>
        <div class="col-lg-4" id="summary-group">
          <div class="form-group">
            <label>Tanggal Transaksi</label>
            <input type="date" id="tanggal" placeholder="Tanggal Transaksi" name="tanggal" class="form-control input-text-lg date-format" required value="${escapeHtml(defaultTanggal)}">
          </div>
          <div class="p-3 mb-4 border-bottom border-top border-2 border-primary form-check form-switch d-flex justify-content-between ps-0" style="font-size: .75em;font-weight: 600;">
            <label class="form-check-label text-primary w-100" for="harta">Nilai Harta</label>
            <input class="form-check-input hide-group" type="checkbox" id="harta" name="harta" ${existingTx?.harta ? 'checked' : ''} disabled="true">
          </div>
          <div class="form-group">
            <label id="penyusutan_label">Penyusutan / Bunga</label>
            <div class="input-group">
              <span class="input-group-text" id="penyusutan_prefix">Rp.</span>
              <input type="text" class="form-control input-text-lg hide-group" placeholder="Penyusutan / Bunga" name="penyusutan_bunga" inputmode="numeric" id="penyusutan_bunga" disabled="true" value="${escapeHtml(defaultPenyusutan)}">
              <span class="info" id="penyusutan_preview"></span>
            </div>
          </div>
          <div class="p-3 mb-4 border-bottom border-top border-2 border-primary form-check form-switch d-flex justify-content-between ps-0" style="font-size: .75em;font-weight: 600;">
            <label class="form-check-label text-primary w-100" for="rutin">Rutin / Non Rutin</label>
            <input class="form-check-input" type="checkbox" id="rutin" name="rutin" ${existingTx?.rutin ? 'checked' : ''}>
          </div>
          <div class="form-group">
            <label>Koneksikan Transaksi</label>
            <select class="form-control" id="relasi_transaksi" placeholder="Koneksikan Transaksi" name="relasi_transaksi">
              <option class="hide" value="" data-placeholder="true" readonly="true">Koneksikan Transaksi</option>
              ${initialRelatedTx ? `<option value="${escapeHtml(initialRelatedTx.id)}" selected>${escapeHtml(initialRelatedTx.barang)}-${escapeHtml(initialRelatedTx.id)}</option>` : ''}
            </select>
          </div>
          <div class="form-group">
            <input type="file" placeholder="Attachment" class="form-control" accept="image/*, application/pdf" name="attachment[]" id="attachment" multiple />
            <div id="existing-attachment-list" class="d-flex flex-wrap gap-2 mt-2"></div>
            <div id="record-attachment-info" class="small text-secondary mt-1" style="display:none;"></div>
            <canvas id="preview-canvas" style="display:none; max-width: 100%;" class="mt-2 rounded border"></canvas>
          </div>
          <div class="form-group">
            <div>
              <textarea name="keterangan" class="form-control border-bottom border-primary mb-2" placeholder="Keterangan" rows="5">${escapeHtml(existingTx?.keterangan || '')}</textarea>
              <input type="submit" class="btn w-100" value="${isEdit ? 'Perbarui Transaksi' : 'Catat Transaksi'}" name="record">
            </div>
          </div>
        </div>
        <div id="ss-dropdown"></div>
      </form>
    </div>
  `;

  const FORM = container.querySelector('form#form');
  const ssDropdown = container.querySelector('#ss-dropdown');
  const rekening_sumber_akhir = container.querySelector('#rekening_sumber_akhir');
  const rekening_masuk_akhir = container.querySelector('#rekening_masuk_akhir');
  const existingAttachmentEl = container.querySelector('#existing-attachment-list');
  const infoEl = container.querySelector('#record-attachment-info');
  const canvas = container.querySelector('#preview-canvas');
  const ctx = canvas?.getContext('2d');
  const penyusutanLabelEl = container.querySelector('#penyusutan_label');
  const penyusutanPrefixEl = container.querySelector('#penyusutan_prefix');
  const penyusutanPreviewEl = container.querySelector('#penyusutan_preview');
  const pairHutangBox = container.querySelector('#pair-hutang-box');
  const pairHutangBungaEl = container.querySelector('#pair_hutang_bunga');

  function updatePairedControls() {
    if (penyusutanPreviewEl) {
      const isHartaPengeluaran = !isEdit && FORM.jenis_transaksi.value === 'Pengeluaran' && FORM.harta.checked;
      if (isHartaPengeluaran) {
        if (penyusutanLabelEl) penyusutanLabelEl.textContent = 'Masa Penyusutan (bulan, 0 = tanpa penyusutan)';
        if (penyusutanPrefixEl) penyusutanPrefixEl.textContent = 'Bln';
        const nominalVal = parseIDNumber(FORM.nominal.value);
        const months = Number.parseInt(parseIDNumber(FORM.penyusutan_bunga.value), 10);
        if (months > 0 && Number.isFinite(nominalVal) && nominalVal > 0) {
          penyusutanPreviewEl.textContent = /*css*/ `Rp ${Math.round(nominalVal / months).toLocaleString('id-ID')}/bln`;
        } else {
          penyusutanPreviewEl.textContent = 'Tanpa penyusutan';
        }
      } else {
        if (penyusutanLabelEl) penyusutanLabelEl.textContent = 'Penyusutan / Bunga';
        if (penyusutanPrefixEl) penyusutanPrefixEl.textContent = 'Rp.';
        penyusutanPreviewEl.textContent = '';
      }
    }

    if (pairHutangBox) {
      const showHutangPair =
        !isEdit && FORM.jenis_transaksi.value === 'Pindah Buku' && Boolean(FORM.rekening_masuk.rekening?.hutang);
      pairHutangBox.classList.toggle('d-none', !showHutangPair);
      if (!showHutangPair && pairHutangBungaEl) {
        pairHutangBungaEl.value = '';
      }
    }
  }

  // Helper to toggle field visibility & disabled state
  FORM.switchStateInput = (element, state = null) => {
    if (typeof element === 'string') element = container.querySelector(element);
    if (!(element instanceof Element) || !FORM.contains(element)) return;
    if (state === null) state = element.disabled;
    if (state === !element.disabled) return;
    element.disabled = !state;
    element.classList.toggle('hide-group', !state);
    if (!state) {
      if (element.type === 'checkbox') {
        element.checked = false;
      } else {
        element.value = '';
      }
      if (element.SlimSelect) {
        setTimeout(() => element.SlimSelect?.setSelected(''), 0);
      }
    }
  };

  if (window.flatpickr && FORM.tanggal) {
    FORM.tanggal.type = 'text';
    FORM.tanggal.readOnly = true;
    flatpickrInstance = window.flatpickr(FORM.tanggal, {
      disableMobile: true,
      dateFormat: 'Y-m-d',
      altInput: true,
      altFormat: 'd M Y',
      altInputClass: 'form-control input-text-lg date-format',
      defaultDate: defaultTanggal,
      onOpen(_dates, _str, instance) {
        const target = instance.altInput || instance.input;
        const cal = instance.calendarContainer;
        if (!target || !cal) return;
        requestAnimationFrame(() => {
          const rect = target.getBoundingClientRect();
          const calW = cal.getBoundingClientRect().width || cal.offsetWidth || 320;
          const left = Math.max(8, Math.min(window.innerWidth - calW - 8, rect.left + (rect.width - calW) / 2));
          cal.style.left = `${left + window.scrollX}px`;
          cal.style.right = 'auto';
        });
      }
    });
  }

  // Initialize SlimSelect widgets (with safe fallback if CDN blocked)
  const setSelectValue = (selectEl, val) => {
    const strVal = val !== null && val !== undefined ? String(val) : '';
    if (selectEl.SlimSelect) {
      selectEl.SlimSelect.setSelected(strVal);
    } else {
      selectEl.value = strVal;
    }
  };

  try {
    await ensureSlimSelect();
  } catch {
    // Fallback to native select if CDN blocked
  }
  if (signal.aborted) return;

  const buildRekeningData = (list, placeholderText) => [
    { placeholder: true, text: placeholderText, value: '' },
    ...list.map(rekeningSelectFormater)
  ];

  if (window.SlimSelect) {
    FORM.jenis_transaksi.SlimSelect = new window.SlimSelect({
      select: FORM.jenis_transaksi,
      settings: {
        contentLocation: ssDropdown,
        allowDeselect: false
      }
    });
    FORM.rekening_sumber.SlimSelect = new window.SlimSelect({
      select: FORM.rekening_sumber,
      data: buildRekeningData(activeAccounts, 'Rekening Sumber'),
      settings: {
        contentLocation: ssDropdown,
        placeholderText: 'Rekening Sumber',
        allowDeselect: true
      }
    });
    FORM.rekening_masuk.SlimSelect = new window.SlimSelect({
      select: FORM.rekening_masuk,
      data: buildRekeningData(activeAccounts, 'Rekening Masuk'),
      settings: {
        contentLocation: ssDropdown,
        placeholderText: 'Rekening Masuk',
        allowDeselect: true
      }
    });
    FORM.rekening_sumber.SlimSelect.setSelected('');
    FORM.rekening_masuk.SlimSelect.setSelected('');
    FORM.kelompok.SlimSelect = new window.SlimSelect({
      select: FORM.kelompok,
      settings: {
        contentLocation: ssDropdown,
        placeholderText: 'Kelompok Transaksi',
        allowDeselect: true
      },
      events: {
        addable: (value) => value
      }
    });
    FORM.kelompok.SlimSelect.setSelected('');
    FORM.relasi_transaksi.SlimSelect = new window.SlimSelect({
      select: FORM.relasi_transaksi,
      settings: {
        contentLocation: ssDropdown,
        placeholderText: 'Koneksikan Transaksi',
        allowDeselect: true
      },
      events: {
        search: debouncePromise(async (search) => {
          const q = search.trim();
          if (q.length < 2) return Promise.reject('Setidaknya 2 huruf');
          const rows = await transaksiModel.filter({ search: q, limit: 20 });
          return rows
            .filter((d) => !editId || String(d.id) !== String(editId))
            .map((d) => {
              const rekText = [
                d.nama_rekening_sumber ? `-${d.nama_rekening_sumber}` : '',
                d.nama_rekening_masuk ? `+${d.nama_rekening_masuk}` : ''
              ]
                .filter(Boolean)
                .join(' ');
              const metaRight = [d.kelompok, d.created_at ? String(d.created_at).slice(0, 10) : '']
                .filter(Boolean)
                .join(' · ');
              return {
                text: `${d.barang}-${d.id}`,
                value: String(d.id),
                html: /*html*/ `
                  <div class="w-100 d-flex flex-column gap-1">
                    <div class="d-flex justify-content-between align-items-center gap-2">
                      <strong class="text-truncate">${escapeHtml(d.barang || '')}</strong>
                      <span class="small fw-semibold flex-shrink-0">Rp ${escapeHtml(Number(d.nominal || 0).toLocaleString('id-ID'))}</span>
                    </div>
                    <div class="d-flex justify-content-between align-items-center gap-2 small opacity-75">
                      <span class="text-truncate">#${escapeHtml(d.id)} &middot; ${escapeHtml(rekText || d.jenis_transaksi || '')}</span>
                      <span class="text-truncate flex-shrink-0">${escapeHtml(metaRight)}</span>
                    </div>
                  </div>
                `
              };
            });
        }, 350)
      }
    });

    slimSelectInstances.push(
      FORM.jenis_transaksi.SlimSelect,
      FORM.rekening_sumber.SlimSelect,
      FORM.rekening_masuk.SlimSelect,
      FORM.kelompok.SlimSelect,
      FORM.relasi_transaksi.SlimSelect
    );
  } else {
    const htmlOptions = activeAccounts
      .map((a) => /*html*/ `<option value="${escapeHtml(a.id)}">${escapeHtml(a.nama)}</option>`)
      .join('');
    FORM.rekening_sumber.insertAdjacentHTML('beforeend', htmlOptions);
    FORM.rekening_masuk.insertAdjacentHTML('beforeend', htmlOptions);
  }

  FORM.rekening_sumber.lawan = FORM.rekening_masuk;
  FORM.rekening_masuk.lawan = FORM.rekening_sumber;

  function validateRekeningSelection(e) {
    const masukVal = FORM.rekening_masuk.value;
    const sumberVal = FORM.rekening_sumber.value;
    const masukRek = FORM.rekening_masuk.rekening;
    const sumberRek = FORM.rekening_sumber.rekening;

    const resetSelect = () => {
      e.target.rekening = null;
      if (e.target.SlimSelect) {
        setTimeout(() => e.target.SlimSelect?.setSelected(''), 0);
      } else {
        e.target.value = '';
      }
    };

    if (masukVal && sumberVal && masukVal === sumberVal) {
      showAlert('Tidak bisa pindah buku sama rekening', 'warning');
      resetSelect();
      return false;
    }
    if (masukRek?.harta || sumberRek?.harta) {
      showAlert('Rekening Aset Harta tidak boleh langsung pindah buku', 'warning');
      resetSelect();
      return false;
    }
    if (masukRek?.isAsing && sumberRek?.isAsing && masukRek.nominal_asing !== sumberRek.nominal_asing) {
      showAlert('Tidak bisa pindah buku antar rekening dengan jenis uang asing berbeda', 'warning');
      resetSelect();
      return false;
    }
    return true;
  }

  function hitung() {
    const { nominal, nominal_asing, kuantitas, total, total_asing, rekening_sumber, rekening_masuk } = FORM;

    const qty = Math.max(1, Number.parseFloat(kuantitas.value) || 1);
    const nominalIDR = nominal.value ? parseIDNumber(nominal.value) : null;
    const nominalAsing = nominal_asing.value ? parseIDNumber(nominal_asing.value) : null;

    const sumber = rekening_sumber.rekening;
    const masuk = rekening_masuk.rekening;

    const formatSaldo = (val) => Number(val || 0).toLocaleString('id-ID');
    const formatDisplaySaldo = (val) => (Number.isInteger(val) ? `${formatSaldo(val)},-` : formatSaldo(val));

    const totalIDR = nominalIDR !== null ? nominalIDR * qty : 0;
    const totalAsing = nominalAsing !== null ? nominalAsing * qty : 0;
    const saldoAkhirMasuk = Number(masuk?.saldo || 0) + totalIDR;
    const saldoAkhirSumber = Number(sumber?.saldo || 0) - totalIDR;
    const saldoAkhirMasukAsing = Number(masuk?.saldo_asing || 0) + totalAsing;
    const saldoAkhirSumberAsing = Number(sumber?.saldo_asing || 0) - totalAsing;

    total.value = totalIDR > 0 ? formatSaldo(totalIDR) : '';
    total_asing.value = totalAsing > 0 ? formatSaldo(totalAsing) : '';
    rekening_sumber_akhir.innerHTML = '';
    rekening_masuk_akhir.innerHTML = '';

    if (nominalIDR !== null && nominal.value.trim() !== '' && qty) {
      if (sumber) {
        rekening_sumber_akhir.innerHTML = /*html*/ `
          <p class="d-flex justify-content-between mb-0 w-100">Saldo Akhir : <b>Rp.${escapeHtml(formatDisplaySaldo(saldoAkhirSumber))}</b></p>
        `;
      }
      if (masuk) {
        rekening_masuk_akhir.innerHTML = /*html*/ `
          <p class="d-flex justify-content-between mb-0 w-100">Saldo Akhir : <b>Rp.${escapeHtml(formatDisplaySaldo(saldoAkhirMasuk))}</b></p>
        `;
      }
    }

    if (nominalAsing !== null && nominal_asing.value.trim() !== '' && qty) {
      if (sumber && sumber.isAsing) {
        rekening_sumber_akhir.innerHTML = /*html*/ `
          <p class="d-flex justify-content-between mb-0 w-100">Saldo Akhir : <b>${escapeHtml(formatDisplaySaldo(saldoAkhirSumberAsing))}&nbsp;${escapeHtml(sumber.nominal_asing)}</b></p>
          <small class="d-flex justify-content-end w-100">Rp.&nbsp;${escapeHtml(formatDisplaySaldo(saldoAkhirSumber))}</small>
        `;
      }
      if (masuk && masuk.isAsing) {
        rekening_masuk_akhir.innerHTML = /*html*/ `
          <p class="d-flex justify-content-between mb-0 w-100">Saldo Akhir : <b>${escapeHtml(formatDisplaySaldo(saldoAkhirMasukAsing))}&nbsp;${escapeHtml(masuk.nominal_asing)}</b></p>
          <small class="d-flex justify-content-end w-100">Rp.&nbsp;${escapeHtml(formatDisplaySaldo(saldoAkhirMasuk))}</small>
        `;
      }
    }
  }

  function updateAsingVisibility() {
    const sumber = FORM.rekening_sumber.rekening;
    const masuk = FORM.rekening_masuk.rekening;
    const asingRek = sumber?.isAsing ? sumber : masuk?.isAsing ? masuk : null;
    const isAsing = Boolean(asingRek);

    FORM.switchStateInput(FORM.nominal_asing, isAsing);
    FORM.switchStateInput(FORM.total_asing, isAsing);

    if (asingRek) {
      const code = asingRek.nominal_asing || 'Asing';
      container.querySelector('#nominalasing').textContent = code;
      container.querySelector('#totalasing').textContent = code;
    } else {
      container.querySelector('#nominalasing').textContent = 'Rp.';
      container.querySelector('#totalasing').textContent = 'Rp.';
    }
  }

  function rekeningSelectEvent(e) {
    if (e.target.disabled) return;
    e.target.rekening = accountMap.get(String(e.target.value)) || null;
    hitung();

    const isPindahBuku = JENIS_TRANSAKSI[2] === FORM.jenis_transaksi.value;
    if (isPindahBuku && !validateRekeningSelection(e)) {
      hitung();
      updateAsingVisibility();
      return;
    }

    updateAsingVisibility();
  }

  FORM.harta.State = FORM.harta.checked;
  FORM.harta.switchState = (state = !FORM.harta.State, preserveSelection = false) => {
    const jenis = FORM.jenis_transaksi.value || defaultJenis;
    const isHartaPengeluaran = state && jenis === 'Pengeluaran';
    if (state === FORM.harta.State && !preserveSelection) return;
    FORM.relasi_transaksi.required = false;
    FORM.switchStateInput(FORM.penyusutan_bunga, state);
    if (isHartaPengeluaran && !isEdit && !FORM.penyusutan_bunga.value) {
      FORM.penyusutan_bunga.value = '48';
    }

    const masukList = isHartaPengeluaran ? activeAccounts.filter((r) => r.harta) : activeAccounts;
    const prevMasuk = preserveSelection ? FORM.rekening_masuk.value : '';

    if (FORM.rekening_masuk.SlimSelect) {
      const masukPlaceholder = isHartaPengeluaran ? 'Rekening Aset Harta' : 'Rekening Masuk';
      FORM.rekening_masuk.SlimSelect.setData(buildRekeningData(masukList, masukPlaceholder));
      const matched = masukList.some((a) => String(a.id) === String(prevMasuk));
      const fallbackId = isHartaPengeluaran && !matched && masukList.length > 0 ? String(masukList[0].id) : '';
      setSelectValue(FORM.rekening_masuk, matched ? prevMasuk : fallbackId);
    }

    FORM.rekening_masuk.rekening = accountMap.get(String(FORM.rekening_masuk.value)) || null;
    FORM.switchStateInput(FORM.rekening_masuk, jenis === 'Pemasukan' || jenis === 'Pindah Buku' || isHartaPengeluaran);
    FORM.harta.State = state;
    updateAsingVisibility();
    hitung();
    updatePairedControls();
  };

  FORM.rutin.State = FORM.rutin.checked;
  FORM.rutin.switchState = (state = !FORM.rutin.State) => {
    if (state === FORM.rutin.State) return;
    FORM.kelompok.required = state;
    FORM.rutin.State = state;
  };

  function formState(e) {
    const jenis_transaksi = e?.target?.value ?? FORM.jenis_transaksi.value ?? defaultJenis;
    const state = JENIS_TRANSAKSI.map((v) => v === jenis_transaksi);
    const showHartaToggle =
      !isSellHarta && state[0] && (hartaAccounts.length > 0 || (isEdit && Boolean(existingTx?.harta)));

    FORM.switchStateInput(FORM.harta, showHartaToggle);
    if (!showHartaToggle) {
      FORM.harta.checked = false;
    }
    FORM.harta.switchState(showHartaToggle && FORM.harta.checked, true);
    FORM.rutin.switchState(!isSellHarta && (state[0] || state[1]) && FORM.rutin.checked);

    if (!(state[0] || state[2] || isSellHarta)) {
      FORM.rekening_sumber.rekening = null;
      setSelectValue(FORM.rekening_sumber, '');
    }
    FORM.switchStateInput(FORM.rekening_sumber, state[0] || state[2] || isSellHarta);

    const needsMasukField = state[1] || state[2] || (state[0] && FORM.harta.checked);
    if (!needsMasukField) {
      FORM.rekening_masuk.rekening = null;
      setSelectValue(FORM.rekening_masuk, '');
    }
    FORM.switchStateInput(FORM.rekening_masuk, needsMasukField);

    updateAsingVisibility();
    hitung();
    updatePairedControls();
  }

  // Responsive layout switching (keeps sequential Tab order in #main-group)
  const formBreakpoint = window.matchMedia('(min-width: 992px)');
  const summaryGroup = container.querySelector('#summary-group');
  const qtyRow = FORM.kuantitas.closest('.row');
  const moveSummary = () => {
    if (!FORM.isConnected) return;
    if (formBreakpoint.matches) {
      summaryGroup?.prepend(FORM.total_asing.closest('.form-group'));
      summaryGroup?.prepend(FORM.total.closest('.form-group'));
    } else if (qtyRow) {
      qtyRow.insertAdjacentElement('afterend', FORM.total_asing.closest('.form-group'));
      qtyRow.insertAdjacentElement('afterend', FORM.total.closest('.form-group'));
    }
  };
  formBreakpoint.addEventListener('change', moveSummary);
  mediaCleanup = () => formBreakpoint.removeEventListener('change', moveSummary);
  moveSummary();

  // Existing attachments (Edit mode)
  function renderExistingAttachments() {
    if (!existingAttachmentEl) return;
    if (existingAttachments.length === 0) {
      existingAttachmentEl.innerHTML = '';
      return;
    }
    existingAttachmentEl.innerHTML = existingAttachments
      .map(
        (filename, idx) => /*html*/ `
      <span class="badge text-bg-light border text-dark d-inline-flex align-items-center gap-2 py-2 px-2">
        <i class="fas fa-paperclip text-secondary"></i>
        <span class="text-truncate" style="max-width: 170px;">${escapeHtml(filename)}</span>
        <button type="button" class="btn-close" style="font-size: 0.65rem;" data-remove-existing="${idx}" aria-label="Hapus lampiran"></button>
      </span>
    `
      )
      .join('');
  }
  existingAttachmentEl?.addEventListener(
    'click',
    (e) => {
      const btn = e.target.closest('[data-remove-existing]');
      if (!btn) return;
      const idx = Number.parseInt(btn.getAttribute('data-remove-existing'), 10);
      if (!Number.isNaN(idx)) {
        existingAttachments.splice(idx, 1);
        renderExistingAttachments();
      }
    },
    { signal }
  );
  renderExistingAttachments();

  // Preview & attachment intake (file input, paste, Share Target)
  async function previewFiles(files) {
    pendingFiles = files;
    if (!infoEl || !canvas || !ctx) return;

    if (!files.length) {
      infoEl.style.display = 'none';
      canvas.style.display = 'none';
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      return;
    }

    infoEl.innerHTML = /*html*/ `<i class="fas fa-paperclip"></i> <b>${files.length}</b> file dipilih`;
    infoEl.style.display = 'block';

    const file = files[0];
    canvas.style.display = 'none';
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    if (file.type === 'application/pdf') {
      try {
        const pdfjsLib = await ensurePdfJs();
        if (!pdfjsLib || signal.aborted) return;
        const buffer = await file.arrayBuffer();
        const pdf = await pdfjsLib.getDocument({ data: buffer }).promise;
        const page = await pdf.getPage(1);
        const viewport = page.getViewport({ scale: 1.5 });
        canvas.width = viewport.width;
        canvas.height = viewport.height;
        canvas.style.display = 'block';
        await page.render({ canvasContext: ctx, viewport }).promise;
      } catch (err) {
        console.warn('PDF preview error:', err);
      }
    } else if (file.type.startsWith('image/')) {
      const img = new Image();
      const url = URL.createObjectURL(file);
      objectUrls.push(url);
      img.onload = () => {
        const maxWidth = 600;
        const scale = Math.min(maxWidth / img.width, 1);
        canvas.width = img.width * scale;
        canvas.height = img.height * scale;
        canvas.style.display = 'block';
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      };
      img.src = url;
    } else {
      showAlert(`Tipe file tidak didukung: ${file.type || file.name}`, 'warning');
    }
  }

  function handleFileUpload(event) {
    const rawFiles = [...(event.target?.files || event.clipboardData?.files || [])];
    if (rawFiles.length === 0) return;

    if (typeof DataTransfer !== 'undefined' && FORM.attachment) {
      try {
        const dt = new DataTransfer();
        rawFiles.forEach((f) => dt.items.add(f));
        FORM.attachment.files = dt.files;
      } catch {
        // Ignore if DataTransfer assignment is restricted
      }
    }
    previewFiles(rawFiles);
  }

  FORM.attachment?.addEventListener('change', handleFileUpload, { signal });
  document.addEventListener('paste', handleFileUpload, { signal });

  if (sharedFile) {
    previewFiles([sharedFile]);
    showAlert(`Lampiran "${sharedFile.name}" dari Share Target siap diunggah.`, 'info');
  }

  // Wire field events
  FORM.jenis_transaksi.addEventListener('change', formState, { signal });
  FORM.rekening_sumber.addEventListener('change', rekeningSelectEvent, { signal });
  FORM.rekening_masuk.addEventListener('change', rekeningSelectEvent, { signal });
  FORM.harta.addEventListener('change', (e) => e.target.switchState(e.target.checked, true), { signal });
  FORM.rutin.addEventListener('change', (e) => e.target.switchState(e.target.checked), { signal });
  FORM.kuantitas.addEventListener('input', hitung, { signal });
  FORM.kuantitas.addEventListener('keyup', hitung, { signal });

  [FORM.nominal, FORM.nominal_asing, FORM.penyusutan_bunga].forEach((el) => {
    el?.addEventListener(
      'input',
      () => {
        const formatted = formatID(el.value);
        if (el.value !== formatted) el.value = formatted;
        hitung();
        updatePairedControls();
      },
      { signal }
    );
  });

  pairHutangBungaEl?.addEventListener(
    'input',
    () => {
      const formatted = formatID(pairHutangBungaEl.value);
      if (pairHutangBungaEl.value !== formatted) pairHutangBungaEl.value = formatted;
    },
    { signal }
  );

  // Barang / Judul typeahead autocomplete + quick prefill
  const suggestListEl = container.querySelector('#barang-suggest-list');
  let suggestItems = [];
  let suggestIdx = -1;
  let suggestTimer = null;

  const hideSuggest = () => {
    if (suggestListEl) {
      suggestListEl.classList.add('d-none');
      suggestListEl.innerHTML = '';
    }
    suggestItems = [];
    suggestIdx = -1;
  };

  const applySuggestItem = (tx) => {
    if (!tx) return;
    FORM.barang.value = tx.barang || '';
    if (tx.jenis_transaksi && JENIS_TRANSAKSI.includes(tx.jenis_transaksi)) {
      setSelectValue(FORM.jenis_transaksi, tx.jenis_transaksi);
      formState({ target: { value: tx.jenis_transaksi } });
    }
    if (tx.nominal) {
      FORM.nominal.value = formatID(String(tx.nominal).replace('.', ','));
    }
    if (tx.kuantitas) {
      FORM.kuantitas.value = String(tx.kuantitas);
    }
    if (tx.rekening_sumber && accountMap.has(String(tx.rekening_sumber))) {
      setSelectValue(FORM.rekening_sumber, tx.rekening_sumber);
      FORM.rekening_sumber.rekening = accountMap.get(String(tx.rekening_sumber)) || null;
    }
    if (tx.rekening_masuk && accountMap.has(String(tx.rekening_masuk))) {
      setSelectValue(FORM.rekening_masuk, tx.rekening_masuk);
      FORM.rekening_masuk.rekening = accountMap.get(String(tx.rekening_masuk)) || null;
    }
    if (tx.kelompok) {
      if (FORM.kelompok.SlimSelect) {
        const opts = FORM.kelompok.SlimSelect.getData();
        if (!opts.some((o) => o.value === tx.kelompok)) {
          FORM.kelompok.SlimSelect.setData([...opts, { text: tx.kelompok, value: tx.kelompok }]);
        }
      }
      setSelectValue(FORM.kelompok, tx.kelompok);
    }
    FORM.rutin.checked = Boolean(tx.rutin);
    FORM.rutin.switchState(Boolean(tx.rutin));
    updateAsingVisibility();
    hitung();
    updatePairedControls();
    hideSuggest();
    FORM.nominal?.focus();
  };

  const renderSuggestList = () => {
    if (!suggestListEl) return;
    if (suggestItems.length === 0) {
      hideSuggest();
      return;
    }
    suggestListEl.innerHTML = suggestItems
      .map((d, i) => {
        const rekText = [
          d.nama_rekening_sumber ? `-${d.nama_rekening_sumber}` : '',
          d.nama_rekening_masuk ? `+${d.nama_rekening_masuk}` : ''
        ]
          .filter(Boolean)
          .join(' ');
        return /*html*/ `
        <button type="button" class="list-group-item list-group-item-action py-2 px-3${i === suggestIdx ? ' active' : ''}" data-suggest-idx="${i}">
          <div class="d-flex justify-content-between align-items-center gap-2">
            <strong class="text-truncate">${escapeHtml(d.barang || '')}</strong>
            <span class="small fw-semibold flex-shrink-0">Rp ${escapeHtml(Number(d.nominal || 0).toLocaleString('id-ID'))}</span>
          </div>
          <div class="d-flex justify-content-between small opacity-75">
            <span class="text-truncate">${escapeHtml(rekText || d.jenis_transaksi || '')}</span>
            <span class="text-truncate">${escapeHtml(d.kelompok || '')}</span>
          </div>
        </button>
      `;
      })
      .join('');
    suggestListEl.classList.remove('d-none');
  };

  if (!isEdit && !isSellHarta && FORM.barang && suggestListEl) {
    FORM.barang.addEventListener(
      'input',
      () => {
        clearTimeout(suggestTimer);
        const q = FORM.barang.value.trim();
        if (q.length < 2) {
          hideSuggest();
          return;
        }
        suggestTimer = setTimeout(async () => {
          try {
            const rows = await transaksiModel.filter({ search: q, limit: 8 });
            if (signal.aborted) return;
            suggestItems = (rows || []).filter((r) => !r.harta);
            suggestIdx = -1;
            renderSuggestList();
          } catch {
            hideSuggest();
          }
        }, 240);
      },
      { signal }
    );

    FORM.barang.addEventListener(
      'keydown',
      (e) => {
        if (suggestListEl.classList.contains('d-none') || suggestItems.length === 0) return;
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          suggestIdx = (suggestIdx + 1) % suggestItems.length;
          renderSuggestList();
        } else if (e.key === 'ArrowUp') {
          e.preventDefault();
          suggestIdx = (suggestIdx - 1 + suggestItems.length) % suggestItems.length;
          renderSuggestList();
        } else if (e.key === 'Enter' && suggestIdx >= 0) {
          e.preventDefault();
          applySuggestItem(suggestItems[suggestIdx]);
        } else if (e.key === 'Escape') {
          hideSuggest();
        }
      },
      { signal }
    );

    suggestListEl.addEventListener(
      'mousedown',
      (e) => {
        const btn = e.target.closest('[data-suggest-idx]');
        if (!btn) return;
        e.preventDefault();
        const item = suggestItems[Number(btn.dataset.suggestIdx)];
        applySuggestItem(item);
      },
      { signal }
    );

    FORM.barang.addEventListener(
      'blur',
      () => {
        setTimeout(hideSuggest, 120);
      },
      { signal }
    );
  }

  FORM.addEventListener(
    'keydown',
    (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        FORM.requestSubmit();
      }
    },
    { signal }
  );

  if (!isEdit && !isSellHarta && !window.matchMedia('(max-width: 767.98px)').matches) {
    requestAnimationFrame(() => FORM.barang?.focus());
  }

  // Apply initial state / Edit values / URL prefills
  setSelectValue(FORM.jenis_transaksi, defaultJenis);
  formState({ target: { value: defaultJenis } });

  const initSumber = existingTx?.rekening_sumber ?? params?.get('rekening_sumber');
  const initMasuk = existingTx?.rekening_masuk ?? params?.get('rekening_masuk');

  if (existingTx?.harta) {
    FORM.harta.checked = true;
    FORM.harta.switchState(true, true);
  }
  if (initSumber && accountMap.has(String(initSumber))) {
    setSelectValue(FORM.rekening_sumber, initSumber);
    FORM.rekening_sumber.rekening = accountMap.get(String(initSumber));
  }
  if (initMasuk && accountMap.has(String(initMasuk))) {
    setSelectValue(FORM.rekening_masuk, initMasuk);
    FORM.rekening_masuk.rekening = accountMap.get(String(initMasuk));
  }
  if (existingTx?.kelompok) {
    if (FORM.kelompok.SlimSelect) {
      const existingOpts = FORM.kelompok.SlimSelect.getData();
      if (!existingOpts.some((o) => o.value === existingTx.kelompok)) {
        FORM.kelompok.SlimSelect.setData([...existingOpts, { text: existingTx.kelompok, value: existingTx.kelompok }]);
      }
    }
    setSelectValue(FORM.kelompok, existingTx.kelompok);
  }
  if (existingTx?.rutin) {
    FORM.rutin.checked = true;
    FORM.rutin.switchState(true);
  }
  if (initialRelatedTx) {
    setSelectValue(FORM.relasi_transaksi, initialRelatedTx.id);
  }
  if (isSellHarta) {
    if (FORM.rekening_masuk.SlimSelect) {
      const cashAccounts = activeAccounts.filter((r) => !r.harta);
      FORM.rekening_masuk.SlimSelect.setData(buildRekeningData(cashAccounts, 'Rekening Masuk (Kas)'));
    }
    setSelectValue(FORM.rekening_sumber, sellHartaTx.rekening_masuk);
    FORM.rekening_sumber.rekening = accountMap.get(String(sellHartaTx.rekening_masuk)) || null;
    if (sellHartaTx.kelompok) {
      if (FORM.kelompok.SlimSelect) {
        const existingOpts = FORM.kelompok.SlimSelect.getData();
        if (!existingOpts.some((o) => o.value === sellHartaTx.kelompok)) {
          FORM.kelompok.SlimSelect.setData([
            ...existingOpts,
            { text: sellHartaTx.kelompok, value: sellHartaTx.kelompok }
          ]);
        }
      }
      setSelectValue(FORM.kelompok, sellHartaTx.kelompok);
    }
    FORM.jenis_transaksi.SlimSelect?.disable?.();
    FORM.rekening_sumber.SlimSelect?.disable?.();
    FORM.relasi_transaksi.SlimSelect?.disable?.();
    if (sellHartaSisaQty > 0) FORM.kuantitas.max = String(sellHartaSisaQty);
  }
  updateAsingVisibility();
  hitung();
  updatePairedControls();

  // Voice Input integration (FAB visible ONLY while #/record is mounted)
  async function applyVoiceParsed(parsed) {
    if (!parsed) return;

    if (parsed.jenis && JENIS_TRANSAKSI.includes(parsed.jenis)) {
      setSelectValue(FORM.jenis_transaksi, parsed.jenis);
      formState({ target: { value: parsed.jenis } });
    }
    if (parsed.barang) {
      FORM.barang.value = parsed.barang;
    }
    if (Number(parsed.nominal) > 0) {
      FORM.nominal.value = formatID(String(parsed.nominal).replace('.', ','));
    }

    if (parsed.jenis === JENIS_TRANSAKSI[2]) {
      if (parsed.rekSumber) {
        setSelectValue(FORM.rekening_sumber, parsed.rekSumber.id);
        FORM.rekening_sumber.rekening = accountMap.get(String(parsed.rekSumber.id)) || parsed.rekSumber;
      }
      if (parsed.rekMasuk) {
        setSelectValue(FORM.rekening_masuk, parsed.rekMasuk.id);
        FORM.rekening_masuk.rekening = accountMap.get(String(parsed.rekMasuk.id)) || parsed.rekMasuk;
      }
    } else if (parsed.jenis === JENIS_TRANSAKSI[1]) {
      if (parsed.rekMasuk) {
        setSelectValue(FORM.rekening_masuk, parsed.rekMasuk.id);
        FORM.rekening_masuk.rekening = accountMap.get(String(parsed.rekMasuk.id)) || parsed.rekMasuk;
      }
    } else if (parsed.rekSumber) {
      setSelectValue(FORM.rekening_sumber, parsed.rekSumber.id);
      FORM.rekening_sumber.rekening = accountMap.get(String(parsed.rekSumber.id)) || parsed.rekSumber;
    }

    if (parsed.isRutin) {
      FORM.rutin.checked = true;
      FORM.rutin.switchState(true);
    }

    if (parsed.kelompok) {
      const matched = kelompokNames.find((k) => k.toLowerCase() === String(parsed.kelompok).trim().toLowerCase());
      const kelVal = matched || String(parsed.kelompok).trim();
      if (FORM.kelompok.SlimSelect) {
        const existingData = FORM.kelompok.SlimSelect.getData();
        if (!existingData.some((opt) => opt.value === kelVal)) {
          FORM.kelompok.SlimSelect.setData([...existingData, { text: kelVal, value: kelVal }]);
        }
      }
      setSelectValue(FORM.kelompok, kelVal);
    }

    updateAsingVisibility();
    hitung();
    updatePairedControls();
  }

  setVoiceCallback(applyVoiceParsed);
  const pendingVoice = consumePendingVoiceData();
  if (pendingVoice) {
    await applyVoiceParsed(pendingVoice);
  }

  // Submit handler
  FORM.addEventListener(
    'submit',
    async (e) => {
      e.preventDefault();

      const jenis_transaksi = FORM.jenis_transaksi.value;
      const barang = FORM.barang.value.trim();
      const kelompok = FORM.kelompok.value.trim() || null;
      const nominal = parseIDNumber(FORM.nominal.value);
      const kuantitasRaw = Number.parseFloat(FORM.kuantitas.value);
      const kuantitas = Number.isFinite(kuantitasRaw) && kuantitasRaw > 0 ? kuantitasRaw : 1;
      const tanggal = FORM.tanggal.value.trim() || formatDBDate(new Date());
      const harta = FORM.harta.checked;
      const rutin = FORM.rutin.checked;
      const penyusutan_bunga = harta ? parseIDNumber(FORM.penyusutan_bunga.value) : 0;
      const relasiRaw = String(FORM.relasi_transaksi.value || '').trim();
      const relasi_transaksi = relasiRaw ? Number.parseInt(relasiRaw, 10) : null;
      const keterangan = FORM.keterangan.value.trim() || null;

      const isHartaPair = !isEdit && !isSellHarta && jenis_transaksi === 'Pengeluaran' && harta;
      const needsSumber = jenis_transaksi === 'Pengeluaran' || jenis_transaksi === 'Pindah Buku' || isSellHarta;
      const needsMasuk = jenis_transaksi === 'Pemasukan' || jenis_transaksi === 'Pindah Buku' || isHartaPair;
      const rekening_sumber =
        needsSumber && FORM.rekening_sumber.value ? Number.parseInt(FORM.rekening_sumber.value, 10) : null;
      const rekening_masuk =
        needsMasuk && FORM.rekening_masuk.value ? Number.parseInt(FORM.rekening_masuk.value, 10) : null;

      const nominal_asing = !FORM.nominal_asing.disabled ? parseIDNumber(FORM.nominal_asing.value) : 0;

      if (!barang) {
        showAlert('Barang / Judul wajib diisi.', 'warning');
        return;
      }
      if (needsSumber && !rekening_sumber) {
        showAlert('Pilih Rekening Sumber.', 'warning');
        return;
      }
      if (needsMasuk && !rekening_masuk) {
        showAlert(isHartaPair ? 'Pilih Rekening Aset Harta.' : 'Pilih Rekening Masuk.', 'warning');
        return;
      }
      if (rutin && !kelompok) {
        showAlert('Kelompok transaksi wajib diisi untuk transaksi rutin.', 'warning');
        return;
      }
      if (isHartaPair) {
        const mAcc = accountMap.get(String(rekening_masuk));
        if (!mAcc?.harta) {
          showAlert('Rekening Masuk harus bertipe Aset Harta.', 'warning');
          return;
        }
      }
      if (jenis_transaksi === 'Pindah Buku') {
        const sAcc = accountMap.get(String(rekening_sumber));
        const mAcc = accountMap.get(String(rekening_masuk));
        if (rekening_sumber === rekening_masuk) {
          showAlert('Tidak bisa pindah buku sama rekening.', 'warning');
          return;
        }
        if (sAcc?.harta || mAcc?.harta) {
          showAlert('Rekening Aset Harta tidak boleh langsung pindah buku.', 'warning');
          return;
        }
        if (sAcc?.isAsing && mAcc?.isAsing && sAcc.nominal_asing !== mAcc.nominal_asing) {
          showAlert('Tidak bisa pindah buku antar rekening dengan jenis uang asing berbeda.', 'warning');
          return;
        }
      }
      if (isSellHarta) {
        if (sellHartaSisaQty <= 0) {
          showAlert('Stok aset harta ini sudah habis (0 Qty).', 'warning');
          return;
        }
        if (kuantitas > sellHartaSisaQty) {
          showAlert(`Kuantitas jual melebihi sisa aset (${sellHartaSisaQty} Qty).`, 'warning');
          return;
        }
        const mAcc = accountMap.get(String(rekening_masuk));
        if (mAcc?.harta) {
          showAlert('Pilih rekening kas/bank (non-harta) untuk Rekening Masuk.', 'warning');
          return;
        }
      }
      if (!Number.isFinite(nominal) || nominal <= 0) {
        showAlert('Nominal harus lebih besar dari 0.', 'warning');
        return;
      }

      const usePairHarta = isHartaPair && Boolean(rekening_masuk);

      const usePairHutangBunga =
        !isEdit &&
        pairHutangBox &&
        !pairHutangBox.classList.contains('d-none') &&
        parseIDNumber(pairHutangBungaEl?.value || '') > 0;
      const bungaNominal = usePairHutangBunga ? parseIDNumber(pairHutangBungaEl.value) : 0;

      const submitBtn = FORM.record;
      submitBtn.disabled = true;
      submitBtn.value = 'Memproses...';

      try {
        const uploadedNames = [];
        for (const file of pendingFiles) {
          const targetName = generateAttachmentFilename(file.name);
          const savedName = await uploadAttachment(targetName, file);
          uploadedNames.push(savedName);
        }

        const allAttachments = [...existingAttachments, ...uploadedNames];
        const attachment =
          allAttachments.length === 0
            ? null
            : allAttachments.length === 1
              ? allAttachments[0]
              : JSON.stringify(allAttachments);

        const payload = {
          jenis_transaksi,
          harta,
          rutin,
          barang,
          kelompok,
          rekening_sumber,
          rekening_masuk,
          nominal,
          nominal_asing,
          kuantitas,
          penyusutan_bunga,
          tanggal,
          relasi_transaksi,
          attachment,
          keterangan,
          review: existingTx?.review ?? null
        };

        if (isEdit) {
          await transaksiModel.updateTransaksi(existingTx.id, payload);
          showAlert(`Transaksi #${formatRecordId(existingTx.id)} berhasil diperbarui.`, 'success');
        } else {
          const now = new Date();
          const pad = (n) => String(n).padStart(2, '0');
          const created_at = `${formatDBDate(now)} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;

          if (isSellHarta) {
            await transaksiModel.insertBatch([
              {
                jenis_transaksi: 'Pengeluaran',
                harta: true,
                rutin: false,
                barang: sellHartaTx.barang || barang,
                kelompok,
                rekening_sumber: sellHartaTx.rekening_masuk,
                rekening_masuk: null,
                nominal: sellHartaBookUnitNow,
                nominal_asing: 0,
                kuantitas,
                penyusutan_bunga: 0,
                tanggal,
                relasi_transaksi: sellHartaTx.id,
                attachment: null,
                keterangan: keterangan || `Penjualan aset #${sellHartaTx.id}`,
                review: null,
                created_at
              },
              {
                jenis_transaksi: 'Pemasukan',
                harta: false,
                rutin: false,
                barang,
                kelompok,
                rekening_sumber: null,
                rekening_masuk,
                nominal,
                nominal_asing,
                kuantitas,
                penyusutan_bunga: 0,
                tanggal,
                relasi_transaksi: '#1',
                attachment,
                keterangan,
                review: null,
                created_at
              }
            ]);
            showAlert('Penjualan aset harta berhasil dicatat.', 'success');
          } else if (usePairHarta) {
            const months = Number.parseInt(parseIDNumber(FORM.penyusutan_bunga.value), 10) || 0;
            const monthlyDepr = months > 0 ? Math.round(nominal / months) : 0;
            await transaksiModel.insertBatch([
              { ...payload, rekening_masuk: null, harta: false, penyusutan_bunga: 0, created_at },
              {
                jenis_transaksi: 'Pemasukan',
                harta: true,
                rutin: false,
                barang,
                kelompok,
                rekening_sumber: null,
                rekening_masuk,
                nominal,
                nominal_asing,
                kuantitas,
                penyusutan_bunga: monthlyDepr,
                tanggal,
                relasi_transaksi: '#1',
                attachment: null,
                keterangan,
                review: null,
                created_at
              }
            ]);
            showAlert('Transaksi & Aset Harta berhasil disimpan.', 'success');
          } else if (usePairHutangBunga) {
            await transaksiModel.insertBatch([
              { ...payload, created_at },
              {
                jenis_transaksi: 'Pengeluaran',
                harta: false,
                rutin,
                barang: `Bunga / Admin - ${barang}`,
                kelompok,
                rekening_sumber,
                rekening_masuk: null,
                nominal: bungaNominal,
                nominal_asing: 0,
                kuantitas: 1,
                penyusutan_bunga: 0,
                tanggal,
                relasi_transaksi: '#1',
                attachment: null,
                keterangan,
                review: null,
                created_at
              }
            ]);
            showAlert('Pembayaran pokok & bunga/admin berhasil disimpan.', 'success');
          } else {
            await transaksiModel.insertTransaksi({ ...payload, created_at });
            showAlert('Transaksi berhasil disimpan.', 'success');
          }
        }

        window.location.hash = '#/transactions';
      } catch (err) {
        console.error('Gagal menyimpan transaksi:', err);
        showAlert(err?.message || 'Gagal menyimpan transaksi.', 'danger');
        submitBtn.disabled = false;
        submitBtn.value = isEdit ? 'Perbarui Transaksi' : 'Catat Transaksi';
      }
    },
    { signal }
  );
}

export function unmount() {
  cleanupResources();
}
