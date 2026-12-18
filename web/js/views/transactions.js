import { JENIS_TRANSAKSI, DATATABLE_PAGE_LENGTH, DATATABLE_LENGTH_MENU } from '../config.js';
import {
  escapeHtml,
  formatIDR,
  formatDBDate,
  toDateShortMonth,
  showAlert,
  ensurePdfJs,
  attachDateRangePresets,
  getSessionDateRange,
  setSessionDateRange,
  formatRecordId
} from '../utils.js';
import * as transaksiModel from '../models/transaksi.js';
import * as rekeningModel from '../models/rekening.js';
import { downloadAttachment, uploadAttachment } from '../sync/gdrive.js';

export const title = 'Dashboard Transaksi';

let abortController = null;
let flatpickrInstance = null;
let dtTable = null;
let cashFlowChart = null;
let compsChart = null;
let dialogObjectUrls = [];
let dbUpdatedHandler = null;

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
      // Single filename fallback
    }
  }
  return [str];
}

function generateAttachmentFilename(originalName) {
  const cleaned =
    String(originalName || 'file')
      .trim()
      .replace(/[^a-zA-Z0-9._-]/g, '_') || 'file';
  const ts = Date.now();
  const rand = Math.random().toString(36).slice(2, 7);
  return `${ts}_${rand}_${cleaned}`;
}

function revokeDialogObjectUrls() {
  for (const url of dialogObjectUrls) {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // Ignore revoke errors
    }
  }
  dialogObjectUrls = [];
}

function destroyCharts() {
  if (cashFlowChart) {
    try {
      cashFlowChart.destroy();
    } catch {
      // Ignore
    }
    cashFlowChart = null;
  }
  if (compsChart) {
    try {
      compsChart.destroy();
    } catch {
      // Ignore
    }
    compsChart = null;
  }
}

function cleanupResources() {
  if (dbUpdatedHandler) {
    window.removeEventListener('aruslog:db-updated', dbUpdatedHandler);
    dbUpdatedHandler = null;
  }
  const dialogEl = document.querySelector('#tx-detail-dialog');
  if (dialogEl?.open) {
    try {
      dialogEl.close();
    } catch {
      // Ignore
    }
  }
  if (abortController) {
    abortController.abort();
    abortController = null;
  }
  if (dtTable) {
    try {
      dtTable.destroy();
    } catch {
      // Ignore DataTable destroy errors
    }
    dtTable = null;
  }
  if (flatpickrInstance) {
    try {
      flatpickrInstance.destroy();
    } catch {
      // Ignore Flatpickr destroy errors
    }
    flatpickrInstance = null;
  }
  destroyCharts();
  revokeDialogObjectUrls();
}

function enumerateDateRange(startDate, endDate) {
  const days = [];
  const cursor = new Date(`${startDate}T00:00:00Z`);
  const end = new Date(`${endDate}T00:00:00Z`);
  if (Number.isNaN(cursor.getTime()) || Number.isNaN(end.getTime())) return days;

  let guard = 0;
  while (cursor <= end && guard < 1500) {
    days.push(cursor.toISOString().slice(0, 10));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
    guard += 1;
  }
  return days;
}

function renderCashFlowChart(chartContainer, cashFlowRows, startDate, endDate, onDateClick) {
  if (!chartContainer) return;
  if (cashFlowChart) {
    try {
      cashFlowChart.destroy();
    } catch {
      // Ignore
    }
    cashFlowChart = null;
  }

  if (!window.Highcharts) {
    chartContainer.innerHTML = '<div class="text-muted text-center py-4 small">Highcharts tidak tersedia.</div>';
    return;
  }

  const dayMap = new Map();
  for (const row of cashFlowRows || []) {
    const dateKey = String(row.tanggal || '').slice(0, 10);
    if (!dateKey) continue;
    const entry = dayMap.get(dateKey) || { inRutin: 0, inNon: 0, outRutin: 0, outNon: 0 };
    const amt = Number(row.trans) || 0;
    const isRutin = Boolean(row.rutin);
    if (row.jenis_transaksi === 'Pemasukan') {
      if (isRutin) entry.inRutin += amt;
      else entry.inNon += amt;
    } else if (row.jenis_transaksi === 'Pengeluaran') {
      if (isRutin) entry.outRutin += amt;
      else entry.outNon += amt;
    }
    dayMap.set(dateKey, entry);
  }

  let dateKeys = enumerateDateRange(startDate, endDate);
  if (dateKeys.length === 0) {
    dateKeys = Array.from(dayMap.keys()).sort();
  }

  const sInRutin = [];
  const sInNon = [];
  const sOutRutin = [];
  const sOutNon = [];
  const sCashFlow = [];
  let runningCashFlow = 0;

  for (const day of dateKeys) {
    const ts = Date.parse(`${day}T00:00:00Z`);
    const entry = dayMap.get(day) || { inRutin: 0, inNon: 0, outRutin: 0, outNon: 0 };
    const dayIn = entry.inRutin + entry.inNon;
    const dayOut = entry.outRutin + entry.outNon;
    runningCashFlow += dayIn - dayOut;

    sInRutin.push([ts, entry.inRutin]);
    sInNon.push([ts, entry.inNon]);
    sOutRutin.push([ts, entry.outRutin]);
    sOutNon.push([ts, entry.outNon]);
    sCashFlow.push([ts, runningCashFlow]);
  }

  cashFlowChart = window.Highcharts.chart(chartContainer, {
    title: false,
    chart: {
      backgroundColor: 'transparent',
      plotBackgroundColor: 'transparent',
      height: 425,
      events: {
        click(event) {
          const xVal = event?.xAxis?.[0]?.value;
          if (!Number.isFinite(xVal) || dateKeys.length === 0) return;
          let closestDay = dateKeys[0];
          let minDiff = Math.abs(xVal - Date.parse(`${closestDay}T00:00:00Z`));
          for (const d of dateKeys) {
            const diff = Math.abs(xVal - Date.parse(`${d}T00:00:00Z`));
            if (diff < minDiff) {
              minDiff = diff;
              closestDay = d;
            }
          }
          onDateClick?.(closestDay);
        }
      }
    },
    credits: { enabled: false },
    legend: {
      itemStyle: { fontSize: '11px', fontWeight: '500' },
      itemMarginTop: 2,
      itemMarginBottom: 2,
      symbolRadius: 4,
      padding: 4,
      margin: 6
    },
    xAxis: {
      type: 'datetime',
      title: { text: 'Tanggal' }
    },
    yAxis: {
      title: { text: 'Jumlah (Rp.)' },
      stackLabels: { enabled: true }
    },
    tooltip: { shared: true },
    plotOptions: {
      column: {
        stacking: 'normal',
        borderWidth: 0,
        stickyTracking: true,
        cursor: 'pointer',
        point: {
          events: {
            click() {
              const dateStr = new Date(this.x).toISOString().slice(0, 10);
              onDateClick?.(dateStr);
            }
          }
        }
      },
      area: {
        stacking: null,
        lineColor: '#666666',
        lineWidth: 4,
        marker: { lineWidth: 4, lineColor: '#666666' }
      }
    },
    series: [
      { name: 'Pemasukan', type: 'column', stack: 'Pemasukan', data: sInRutin },
      { name: 'Pemasukan (Non Rutin)', type: 'column', stack: 'Pemasukan', data: sInNon },
      { name: 'Pengeluaran', type: 'column', stack: 'Pengeluaran', data: sOutRutin },
      { name: 'Pengeluaran (Non Rutin)', type: 'column', stack: 'Pengeluaran', data: sOutNon },
      { name: 'Cash Flow', type: 'line', data: sCashFlow }
    ]
  });
}

function renderCashflowSankey(chartContainer, rows, onNodeClick) {
  if (!chartContainer) return;
  if (compsChart) {
    try {
      compsChart.destroy();
    } catch {
      // Ignore
    }
    compsChart = null;
  }

  if (!window.Highcharts) {
    chartContainer.innerHTML = '<div class="text-muted text-center py-4 small">Highcharts tidak tersedia.</div>';
    return;
  }

  const linkMap = new Map();
  const transferPairs = new Map();
  const nodeMeta = new Map();
  const addLink = (fromId, fromName, fromColor, toId, toName, toColor, weight) => {
    if (!weight || weight <= 0) return;
    if (!nodeMeta.has(fromId)) nodeMeta.set(fromId, { id: fromId, name: fromName, color: fromColor });
    if (!nodeMeta.has(toId)) nodeMeta.set(toId, { id: toId, name: toName, color: toColor });
    const key = `${fromId}__${toId}`;
    linkMap.set(key, (linkMap.get(key) || 0) + weight);
  };

  for (const r of rows || []) {
    if (r.harta) continue;
    const amt = (Number(r.nominal) || 0) * (Number(r.kuantitas) || 1);
    if (amt <= 0) continue;
    if (r.jenis_transaksi === 'Pemasukan') {
      const srcLabel = r.kelompok || 'Pemasukan';
      const accLabel = r.nama_rekening_masuk || 'Rekening';
      addLink(`in:${srcLabel}`, srcLabel, '#10b981', `acc:${accLabel}`, accLabel, '#04a5e5', amt);
    } else if (r.jenis_transaksi === 'Pengeluaran') {
      const accLabel = r.nama_rekening_sumber || 'Rekening';
      const outLabel = r.kelompok || 'Pengeluaran';
      addLink(`acc:${accLabel}`, accLabel, '#04a5e5', `out:${outLabel}`, outLabel, '#ef4444', amt);
    } else if (r.jenis_transaksi === 'Pindah Buku') {
      const fromAcc = r.nama_rekening_sumber || 'Sumber';
      const toAcc = r.nama_rekening_masuk || 'Tujuan';
      if (fromAcc !== toAcc) {
        const [a, b] = fromAcc < toAcc ? [fromAcc, toAcc] : [toAcc, fromAcc];
        const pairKey = `${a}__${b}`;
        const signed = fromAcc === a ? amt : -amt;
        transferPairs.set(pairKey, (transferPairs.get(pairKey) || 0) + signed);
      }
    }
  }

  const transferTargets = new Set();
  for (const [pairKey, netAmt] of transferPairs.entries()) {
    if (netAmt === 0) continue;
    const [a, b] = pairKey.split('__');
    const [fromAcc, toAcc] = netAmt > 0 ? [a, b] : [b, a];
    transferTargets.add(toAcc);
    addLink(`acc:${fromAcc}`, fromAcc, '#04a5e5', `acc:${toAcc}`, toAcc, '#04a5e5', Math.abs(netAmt));
  }

  const hasTransferStage = transferTargets.size > 0;
  for (const [id, meta] of nodeMeta.entries()) {
    if (id.startsWith('in:')) {
      meta.column = 0;
    } else if (id.startsWith('acc:')) {
      const accName = id.slice(4);
      meta.column = hasTransferStage && transferTargets.has(accName) ? 2 : 1;
    } else if (id.startsWith('out:')) {
      meta.column = hasTransferStage ? 3 : 2;
    }
  }

  const data = Array.from(linkMap.entries()).map(([key, weight]) => {
    const [from, to] = key.split('__');
    return { from, to, weight };
  });

  if (data.length === 0) {
    chartContainer.innerHTML =
      '<div class="text-muted text-center py-5 small">Belum ada aliran cashflow pada rentang ini.</div>';
    return;
  }

  compsChart = window.Highcharts.chart(chartContainer, {
    chart: { type: 'sankey', backgroundColor: 'transparent', plotBackgroundColor: 'transparent', height: 425 },
    title: false,
    credits: { enabled: false },
    tooltip: {
      headerFormat: '',
      pointFormat: '<b>{point.fromNode.name}</b> → <b>{point.toNode.name}</b>: Rp {point.weight:,.0f}',
      nodeFormat: '<b>{point.name}</b>: Rp {point.sum:,.0f}'
    },
    series: [
      {
        type: 'sankey',
        name: 'Aliran Cashflow',
        keys: ['from', 'to', 'weight'],
        nodes: Array.from(nodeMeta.values()),
        data,
        dataLabels: {
          style: { textOutline: 'none', fontWeight: '600', fontSize: '11px' }
        },
        nodeWidth: 16,
        nodePadding: 12,
        point: {
          cursor: 'pointer',
          events: {
            click() {
              if (this.isNode) {
                onNodeClick?.({ isNode: true, id: this.id, name: this.name });
              } else {
                onNodeClick?.({
                  isNode: false,
                  fromId: this.fromNode?.id,
                  fromName: this.fromNode?.name,
                  toId: this.toNode?.id,
                  toName: this.toNode?.name
                });
              }
            }
          }
        }
      }
    ]
  });
  requestAnimationFrame(() => compsChart?.reflow?.());
}

export async function mount(container, params = new URLSearchParams()) {
  cleanupResources();
  abortController = new AbortController();
  const { signal } = abortController;

  const now = new Date();
  const defaultStart = formatDBDate(new Date(now.getFullYear(), now.getMonth(), 1));
  const defaultEnd = formatDBDate(new Date(now.getFullYear(), now.getMonth(), now.getDate()));
  const savedRange = getSessionDateRange(defaultStart, defaultEnd);
  let startDate = savedRange.start;
  let endDate = savedRange.end;
  const parseYmd = (ymd) => {
    const [y, m, d] = ymd.split('-').map(Number);
    return new Date(y, m - 1, d);
  };
  const dateRange = [parseYmd(startDate), parseYmd(endDate)];

  const filterRekeningId = params?.get('rekening') ? String(params.get('rekening')).trim() : '';

  container.innerHTML = /*html*/ `
    <div class="container-fluid px-md-5">
      <div class="card card-saldo">
        <div class="d-flex align-items-center justify-content-between gap-2">
          <span>Saldo Efektif <i class="fas fa-circle-info ms-1 opacity-75" style="font-size: 0.8em; cursor: help;" title="Total saldo rekening aktif non-aset"></i></span>
          <button type="button" id="btn-toggle-amounts" class="btn btn-link p-0 opacity-75 text-decoration-none" style="color: inherit; font-size: 0.95em; line-height: 1;" title="Sembunyikan / Tampilkan angka" aria-label="Sembunyikan atau tampilkan angka">
            <i class="fas fa-eye"></i>
          </button>
        </div>
        <h1 class="h3 saldo" id="text-saldo">Rp 0</h1>
        <hr>
        <a href="#/rekening" id="saldo-rekening-link">
          <span id="saldo-rekening-label">Semua Rekening</span>
          &#10097;
        </a>
      </div>

      <div class="container mb-3">
        <hr>
        <div class="row g-3">
          <div class="col-12" id="date-range-col">
            <div class="date-range input-group">
              <input class="form-control" id="startDate" type="text" placeholder="Mulai" readonly>
              <span class="input-group-text">s/d</span>
              <input class="form-control" id="endDate" type="text" placeholder="Akhir" readonly>
            </div>
          </div>
          <div class="col-12">
            <div class="card rounded-4 p-3">
              <div class="row g-2">
                <div class="col-6 col-sm-4">
                  <div class="p-2 p-sm-3 rounded-3 h-100 text-center" style="background: color-mix(in srgb, var(--bs-success) 10%, transparent); border: 1px solid color-mix(in srgb, var(--bs-success) 24%, transparent);">
                    <div id="label-pemasukan" class="small text-muted fw-semibold mb-1"><i class="fas fa-arrow-down text-success me-1"></i>Pemasukan</div>
                    <div id="text-pemasukan" class="fw-bold text-success" style="font-variant-numeric: tabular-nums; font-size: clamp(0.9rem, 2.2vw, 1.15rem);">Rp 0</div>
                  </div>
                </div>
                <div class="col-6 col-sm-4">
                  <div class="p-2 p-sm-3 rounded-3 h-100 text-center" style="background: color-mix(in srgb, var(--bs-danger) 10%, transparent); border: 1px solid color-mix(in srgb, var(--bs-danger) 24%, transparent);">
                    <div id="label-pengeluaran" class="small text-muted fw-semibold mb-1"><i class="fas fa-arrow-up text-danger me-1"></i>Pengeluaran</div>
                    <div id="text-pengeluaran" class="fw-bold text-danger" style="font-variant-numeric: tabular-nums; font-size: clamp(0.9rem, 2.2vw, 1.15rem);">Rp 0</div>
                  </div>
                </div>
                <div class="col-12 col-sm-4">
                  <div class="p-2 p-sm-3 rounded-3 h-100 text-center" style="background: color-mix(in srgb, var(--primary-color) 10%, transparent); border: 1px solid color-mix(in srgb, var(--primary-color) 26%, transparent);">
                    <div id="label-net" class="small text-muted fw-semibold mb-1"><i class="fas fa-scale-balanced text-primary me-1"></i>Net Cashflow</div>
                    <div id="text-net" class="fw-bold text-primary" style="font-variant-numeric: tabular-nums; font-size: clamp(0.9rem, 2.2vw, 1.15rem);">Rp 0</div>
                  </div>
                </div>
              </div>
              <div class="d-flex justify-content-center align-items-center gap-3 mt-2 pt-2 border-top" style="font-size: 0.8rem; border-color: color-mix(in srgb, var(--primary-color) 15%, transparent) !important;">
                <a href="#/wishlist" class="text-decoration-none fw-semibold" style="color: var(--primary-color);"><i class="fas fa-star me-1"></i>Wishlist</a>
                <span class="text-muted opacity-50">|</span>
                <a href="#/analisis" class="text-decoration-none fw-semibold" style="color: var(--primary-color);"><i class="fas fa-chart-line me-1"></i>Analisis</a>
              </div>
            </div>
          </div>
          <div class="col-12 col-md-6" id="chart-cashflow-col">
            <div class="card rounded-4 h-100 overflow-hidden">
              <div class="card-body">
                <h2 class="h6 text-center card-title">Tren Cashflow</h2>
                <div id="arusKasChart" style="min-height: 425px;"></div>
              </div>
            </div>
          </div>
          <div class="col-12 col-md-6" id="chart-treemap-col">
            <div class="card rounded-4 h-100 overflow-hidden">
              <div class="card-body">
                <h2 class="h6 text-center card-title">Alur Cashflow</h2>
                <div id="treemapChart" style="min-height: 425px;"></div>
              </div>
            </div>
          </div>
        </div>
      </div>

      <div id="tx-table-container" class="container">
        <div class="table-wrapper">
        <table data-label="List Transaksi" class="table table-responsive myTable border-bottom display" id="FormatTable">
          <thead class="sticky-top">
            <tr>
              <th scope="col">ID</th>
              <th scope="col"></th>
              <th scope="col">Barang / Judul</th>
              <th scope="col">Rekening</th>
              <th scope="col">Nominal</th>
              <th scope="col">Total</th>
              <th scope="col">Rutin</th>
              <th scope="col">Kelompok</th>
              <th scope="col">Tanggal</th>
              <th scope="col">Keterangan</th>
            </tr>
          </thead>
          <tbody></tbody>
        </table>
        </div>
      </div>
    </div>

    <dialog id="tx-detail-dialog" style="width: min(88dvw, 900px); max-width: 95vw;">
      <div class="dialog-header mb-2">
        <h4 class="fw-bold w-100 text-center" id="dialog-title"></h4>
        <form method="dialog">
          <button type="submit" aria-label="Tutup"><i class="fas fs-4 fw-bold fa-times"></i></button>
        </form>
      </div>
      <div class="dialog-body row flex-row">
        <div class="col-md-8" id="dialog-detail-col"></div>
        <div class="col-md-4">
          <form id="form" style="--primary-color:var(--secondary-color)">
            <input type="hidden" name="id">
            <div class="form-group">
              <label class="fw-bold small text-secondary text-start w-100">Review / Catatan</label>
              <textarea name="review" class="form-control mt-1 border-bottom border-primary mb-3 text-start" autocomplete="off" placeholder="Tulis review atau catatan transaksi..." rows="3"></textarea>

              <label class="fw-bold small text-secondary mt-1 d-flex justify-content-between align-items-center">
                <span><i class="fas fa-camera me-1"></i> Tambah Lampiran / Foto</span>
                <small id="modal-attachment-info" class="text-primary fw-normal" style="display:none;"></small>
              </label>
              <input type="file" name="attachment[]" id="modal-attachment" multiple accept="image/*, application/pdf" class="form-control form-control-sm mb-3" />

              <input type="submit" class="btn w-100 fw-semibold mt-1" style="background-color: var(--primary-color); color: #fbfbfb; border: none;" value="Simpan Review & Lampiran" name="record">
              <a href="#/record" class="btn btn-outline-primary w-100 mt-2 fw-semibold" style="color: var(--primary-color); border-color: var(--primary-color); background: transparent;" id="dialog-edit-link">
                <i class="fas fa-pen me-1"></i>Edit Transaksi
              </a>
              <button type="button" class="btn btn-outline-warning w-100 mt-2 fw-semibold d-none" id="btn-dispose-harta">
                <i class="fas fa-box-open me-1"></i>Hapus / Jual Aset
              </button>
              <hr>
              <button type="button" class="btn w-100 fw-semibold" style="background-color: var(--bs-danger, #dc3545); color: #fbfbfb; border: none;" id="btn-delete">Hapus <i class="fas fa-trash-alt ms-1"></i></button>
            </div>
          </form>
          <div id="attachment-gallery-container" class="mt-2 text-center" style="display:none;">
            <div class="d-flex justify-content-between align-items-center mb-1">
              <small class="fw-bold text-secondary" id="attachment-counter"><i class="fas fa-paperclip"></i> Lampiran (<span id="attachment-idx">1</span>/<span id="attachment-total">1</span>)</small>
              <a id="attachment-open-btn" href="#" target="_blank" class="btn btn-sm btn-outline-primary py-0 px-2" style="font-size: 0.75rem;">
                Buka File <i class="fas fa-external-link-alt"></i>
              </a>
            </div>
            <div class="border rounded p-1 bg-body-tertiary position-relative" style="min-height: 80px; overflow: hidden;">
              <a id="attachment" href="#" target="_blank">
                <canvas id="preview-canvas" class="img-fluid" style="display:none; max-height: 380px; margin: 0 auto;"></canvas>
              </a>
            </div>
            <div id="attachment-selector" class="d-flex flex-wrap gap-1 justify-content-center mt-2" style="display:none;"></div>
          </div>
        </div>
        <div class="col-12 mt-3" id="dialog-related-section" style="display:none;">
          <hr>
          <div class="d-flex justify-content-between align-items-center mb-2">
            <h6 class="fw-bold text-primary mb-0"><i class="fas fa-layer-group"></i> Transaksi Terkait (<span id="dialog-related-count">0</span>)</h6>
            <div id="dialog-related-total-badge"></div>
          </div>
          <div class="table-responsive">
            <table class="table table-sm table-bordered align-middle text-center mb-0" id="dialog-related-table" style="font-size: 0.85em;">
              <thead style="background: color-mix(in srgb, var(--primary-color) 18%, var(--bs-card-bg));">
                <tr>
                  <th>ID</th>
                  <th>Tipe</th>
                  <th>Barang</th>
                  <th>Rekening</th>
                  <th>Nominal</th>
                  <th>Qty</th>
                  <th>Total</th>
                  <th>Keterangan</th>
                </tr>
              </thead>
              <tbody></tbody>
              <tfoot class="fw-bold bg-light"></tfoot>
            </table>
          </div>
        </div>
      </div>
    </dialog>
  `;

  const startInput = container.querySelector('#startDate');
  const endInput = container.querySelector('#endDate');
  const textSaldoEl = container.querySelector('#text-saldo');
  const saldoLabelEl = container.querySelector('#saldo-rekening-label');
  const toggleAmountsBtn = container.querySelector('#btn-toggle-amounts');
  const syncAmountsHidden = (hidden) => {
    document.body.classList.toggle('hide-amounts', hidden);
    const icon = toggleAmountsBtn?.querySelector('i');
    if (icon) {
      icon.className = hidden ? 'fas fa-eye-slash' : 'fas fa-eye';
    }
  };
  syncAmountsHidden(localStorage.getItem('aruslog_hide_amounts') === '1');
  toggleAmountsBtn?.addEventListener(
    'click',
    () => {
      const nextHidden = !document.body.classList.contains('hide-amounts');
      localStorage.setItem('aruslog_hide_amounts', nextHidden ? '1' : '0');
      syncAmountsHidden(nextHidden);
    },
    { signal }
  );
  const textPemasukanEl = container.querySelector('#text-pemasukan');
  const textPengeluaranEl = container.querySelector('#text-pengeluaran');
  const textNetEl = container.querySelector('#text-net');
  const chartCashflowEl = container.querySelector('#arusKasChart');
  const chartCompsEl = container.querySelector('#treemapChart');
  const tableEl = container.querySelector('#FormatTable');

  const MODAL = container.querySelector('#tx-detail-dialog');
  const FORM = MODAL.querySelector('form#form');
  const detailCol = MODAL.querySelector('#dialog-detail-col');
  const relatedSection = MODAL.querySelector('#dialog-related-section');
  const relatedTbody = MODAL.querySelector('#dialog-related-table tbody');
  const relatedTfoot = MODAL.querySelector('#dialog-related-table tfoot');
  const relatedCount = MODAL.querySelector('#dialog-related-count');
  const relatedTotalBadge = MODAL.querySelector('#dialog-related-total-badge');
  const modalAttachmentInput = MODAL.querySelector('#modal-attachment');
  const modalAttachmentInfo = MODAL.querySelector('#modal-attachment-info');
  const editLinkEl = MODAL.querySelector('#dialog-edit-link');
  const disposeHartaBtn = MODAL.querySelector('#btn-dispose-harta');
  const deleteBtnEl = MODAL.querySelector('#btn-delete');

  const canvas = MODAL.querySelector('#preview-canvas');
  const ctx = canvas?.getContext('2d');
  const galleryContainer = MODAL.querySelector('#attachment-gallery-container');
  const attachmentSelector = MODAL.querySelector('#attachment-selector');
  const attachmentIdxEl = MODAL.querySelector('#attachment-idx');
  const attachmentTotalEl = MODAL.querySelector('#attachment-total');
  const openBtn = MODAL.querySelector('#attachment-open-btn');
  const attachmentLink = MODAL.querySelector('a#attachment');

  let currentDialogTx = null;

  MODAL?.addEventListener(
    'click',
    (e) => {
      if (e.target === MODAL) MODAL.close();
    },
    { signal }
  );
  MODAL?.addEventListener(
    'close',
    () => {
      revokeDialogObjectUrls();
    },
    { signal }
  );

  modalAttachmentInput?.addEventListener(
    'change',
    () => {
      const count = modalAttachmentInput.files?.length || 0;
      if (modalAttachmentInfo) {
        if (count > 0) {
          modalAttachmentInfo.textContent = /*css*/ `${count} file dipilih`;
          modalAttachmentInfo.style.display = 'inline';
        } else {
          modalAttachmentInfo.textContent = '';
          modalAttachmentInfo.style.display = 'none';
        }
      }
    },
    { signal }
  );

  async function renderDialogAttachment(filename) {
    if (!canvas || !ctx) return;
    canvas.style.display = 'none';
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (!filename) return;

    try {
      const blob = await downloadAttachment(filename);
      if (signal.aborted || !blob) return;

      const objUrl = URL.createObjectURL(blob);
      dialogObjectUrls.push(objUrl);

      const downloadName = filename.replace(/\.gz$/i, '');
      if (attachmentLink) {
        attachmentLink.href = objUrl;
        attachmentLink.download = downloadName;
      }
      if (openBtn) {
        openBtn.href = objUrl;
        openBtn.download = downloadName;
      }

      const lower = downloadName.toLowerCase();
      const isPdf = blob.type === 'application/pdf' || lower.endsWith('.pdf');
      if (isPdf) {
        const pdfjsLib = await ensurePdfJs();
        if (!pdfjsLib || signal.aborted) return;
        const bytes = new Uint8Array(await blob.arrayBuffer());
        const pdf = await pdfjsLib.getDocument({ data: bytes }).promise;
        const page = await pdf.getPage(1);
        const viewport = page.getViewport({ scale: 1.5 });
        canvas.height = viewport.height;
        canvas.width = viewport.width;
        await page.render({ canvasContext: ctx, viewport }).promise;
        canvas.style.display = 'block';
      } else {
        const img = new Image();
        img.onload = () => {
          const maxWidth = 600;
          const scale = Math.min(maxWidth / img.width, 1);
          canvas.width = img.width * scale;
          canvas.height = img.height * scale;
          canvas.style.display = 'block';
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        };
        img.src = objUrl;
      }
    } catch (err) {
      console.warn('Gagal merender lampiran:', err);
    }
  }

  async function openDetailDialog(txId, sourceTr = null) {
    const tx = await transaksiModel.getById(txId);
    if (signal.aborted || !tx) return;

    currentDialogTx = tx;
    revokeDialogObjectUrls();

    MODAL.querySelector('#dialog-title').textContent = tx.barang || `#${formatRecordId(tx.id)}`;
    detailCol.innerHTML = '';
    relatedSection.style.display = 'none';
    relatedTbody.innerHTML = '';
    relatedTfoot.innerHTML = '';

    if (!sourceTr) {
      sourceTr = tableEl?.querySelector(`tbody tr[data-tx-id="${CSS.escape(String(tx.id))}"]`) || null;
    }

    if (sourceTr) {
      sourceTr.querySelectorAll('td').forEach((td) => {
        if (td.dataset.label === 'Keterangan') return;
        const divEl = document.createElement('div');
        divEl.className =
          'd-flex flex-row p-3 align-items-center mb-2 border-2 border-bottom border-primary justify-content-between w-100';
        divEl.innerHTML = /*html*/ `<div class="fw-bold">${escapeHtml(td.dataset.label || '')}</div><div>${td.innerHTML}</div>`;
        detailCol.appendChild(divEl);
      });
    } else {
      const accMap = new Map((await rekeningModel.getAll()).map((a) => [String(a.id), a]));
      if (signal.aborted) return;
      const sumberNama = tx.rekening_sumber
        ? accMap.get(String(tx.rekening_sumber))?.nama || `#${tx.rekening_sumber}`
        : '';
      const masukNama = tx.rekening_masuk ? accMap.get(String(tx.rekening_masuk))?.nama || `#${tx.rekening_masuk}` : '';
      const rekText = [sumberNama, masukNama].filter(Boolean).join(' → ') || '-';
      let currentDialogSisaQty = Number(tx.kuantitas) || 1;
      const isActiveHartaIn = Boolean(tx.harta && tx.jenis_transaksi === 'Pemasukan');
      if (disposeHartaBtn) {
        disposeHartaBtn.classList.add('d-none');
        disposeHartaBtn.dataset.sisaQty = String(currentDialogSisaQty);
      }

      const dep = computeRowDepreciation(tx);
      const effNom = dep ? dep.unitNow : Number(tx.nominal) || 0;
      const totalIdr = effNom * (Number(tx.kuantitas) || 1);

      const pairs = [
        ['ID', String(tx.id).length > 6 ? String(tx.id) : String(tx.id).padStart(4, '0')],
        ['Jenis Transaksi', tx.jenis_transaksi],
        ['Barang / Judul', tx.barang || '-'],
        ['Rekening', rekText],
        ['Nominal', formatIDR(effNom)],
        ['Total', formatIDR(totalIdr)],
        ['Rutin', tx.rutin ? 'Rutin' : 'Non Rutin'],
        ['Kelompok', tx.kelompok || '-'],
        ['Tanggal', toDateShortMonth(tx.tanggal) || tx.tanggal || '-']
      ];
      for (const [label, val] of pairs) {
        const divEl = document.createElement('div');
        divEl.className =
          'd-flex flex-row p-3 align-items-center mb-2 border-2 border-bottom border-primary justify-content-between w-100';
        divEl.innerHTML = /*html*/ `<div class="fw-bold">${escapeHtml(label)}</div><div>${escapeHtml(val)}</div>`;
        detailCol.appendChild(divEl);
      }
    }

    let currentDialogSisaQty = Number(tx.kuantitas) || 1;
    const isActiveHartaIn = Boolean(tx.harta && tx.jenis_transaksi === 'Pemasukan');
    if (disposeHartaBtn) {
      disposeHartaBtn.classList.add('d-none');
      disposeHartaBtn.dataset.sisaQty = String(currentDialogSisaQty);
    }

    const dep = computeRowDepreciation(tx);
    const depSuffix = dep
      ? `\n\n[\n\tBulan: ${dep.months},\n\tTotal Susut/Unit: ${dep.totalSusutUnit.toLocaleString('en-US')},\n\tNilai Awal Buku: ${dep.unitInit.toLocaleString('en-US')}\n]`
      : '';
    const ketEl = document.createElement('div');
    ketEl.className = 'd-flex flex-row justify-content-between w-100 pt-3 px-5';
    ketEl.innerHTML = /*html*/ `<pre class="no-decoration" style="white-space: pre-wrap;">${escapeHtml((tx.keterangan || '') + depSuffix)}</pre>`;
    detailCol.appendChild(ketEl);

    if (isActiveHartaIn) {
      const soldQty = await transaksiModel.getHartaSoldQty(tx.id);
      if (signal.aborted) return;
      const totalQty = Number(tx.kuantitas) || 1;
      currentDialogSisaQty = Math.max(0, totalQty - soldQty);
      if (disposeHartaBtn) {
        disposeHartaBtn.dataset.sisaQty = String(currentDialogSisaQty);
        disposeHartaBtn.classList.toggle('d-none', currentDialogSisaQty <= 0);
      }
      if (soldQty > 0) {
        const effNom = dep ? dep.unitNow : Number(tx.nominal) || 0;
        const totalRow = Array.from(detailCol.children).find(
          (el) => el.firstElementChild?.textContent?.trim() === 'Total'
        );
        if (totalRow?.lastElementChild) {
          const sisaText =
            currentDialogSisaQty > 0
              ? `Sisa ${currentDialogSisaQty} dari ${totalQty} Qty`
              : `Habis / 0 dari ${totalQty} Qty`;
          totalRow.lastElementChild.innerHTML = /*html*/ `<div class="nominal fw-bold text-success">${escapeHtml(formatIDR(effNom * currentDialogSisaQty))} <span class="small">(${escapeHtml(sisaText)})</span></div>`;
        }
      }
    }

    FORM.review.value = tx.review || '';
    FORM.id.value = tx.id;
    editLinkEl.href = `#/record?id=${encodeURIComponent(tx.id)}`;
    if (modalAttachmentInput) modalAttachmentInput.value = '';
    if (modalAttachmentInfo) {
      modalAttachmentInfo.textContent = '';
      modalAttachmentInfo.style.display = 'none';
    }

    canvas.style.display = 'none';
    ctx?.clearRect(0, 0, canvas.width, canvas.height);
    if (galleryContainer) galleryContainer.style.display = 'none';
    if (attachmentSelector) {
      attachmentSelector.innerHTML = '';
      attachmentSelector.style.display = 'none';
    }

    const attachments = parseAttachmentList(tx.attachment);
    if (attachments.length > 0) {
      if (galleryContainer) galleryContainer.style.display = 'block';
      if (attachmentTotalEl) attachmentTotalEl.textContent = String(attachments.length);
      if (attachmentIdxEl) attachmentIdxEl.textContent = '1';

      if (attachments.length > 1 && attachmentSelector) {
        attachmentSelector.style.display = 'flex';
        attachments.forEach((attName, idx) => {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = `btn btn-sm ${idx === 0 ? 'btn-primary' : 'btn-outline-secondary'} py-0 px-2`;
          btn.style.fontSize = '0.75rem';
          btn.textContent = /*css*/ `File ${idx + 1}`;
          btn.addEventListener(
            'click',
            (ev) => {
              ev.preventDefault();
              attachmentSelector.querySelectorAll('button').forEach((b) => {
                b.className = 'btn btn-sm btn-outline-secondary py-0 px-2';
                b.style.fontSize = '0.75rem';
              });
              btn.className = 'btn btn-sm btn-primary py-0 px-2';
              btn.style.fontSize = '0.75rem';
              if (attachmentIdxEl) attachmentIdxEl.textContent = String(idx + 1);
              renderDialogAttachment(attName);
            },
            { signal }
          );
          attachmentSelector.appendChild(btn);
        });
      }
      renderDialogAttachment(attachments[0]);
    }

    if (!MODAL.open) {
      MODAL.showModal();
    }

    const family = await transaksiModel.getRelatedFamily(tx.id);
    if (signal.aborted) return;

    if (family && family.count > 1) {
      relatedCount.textContent = String(family.count);
      const hasBoth = family.total_in > 0 && family.total_out > 0;
      relatedTotalBadge.innerHTML = hasBoth
        ? /*html*/ `<span class="badge bg-primary fs-6">Net: ${escapeHtml(formatIDR(family.net))}</span>`
        : /*html*/ `<span class="badge bg-primary fs-6">Grand Total: ${escapeHtml(formatIDR(family.total))}</span>`;

      const typeColor = { Pengeluaran: 'danger', Pemasukan: 'success', 'Pindah Buku': 'warning' };
      relatedTbody.innerHTML = family.data
        .map((m) => {
          const isCurrent = String(m.id) === String(tx.id);
          const relRek = [m.nama_rekening_sumber, m.nama_rekening_masuk].filter(Boolean).join(' → ') || '-';
          const color = typeColor[m.jenis_transaksi] || 'secondary';
          const rowTotal = (Number(m.nominal) || 0) * (Number(m.kuantitas) || 1);
          return /*html*/ `
          <tr class="${isCurrent ? 'fw-semibold' : ''}" data-related-id="${escapeHtml(m.id)}" style="${isCurrent ? 'background: color-mix(in srgb, var(--primary-color) 20%, transparent);' : ''} cursor: pointer;">
            <td>#${escapeHtml(formatRecordId(m.id))}${isCurrent ? ' <span class="badge bg-primary">Saat Ini</span>' : ''}</td>
            <td><span class="badge bg-${color}">${escapeHtml(m.jenis_transaksi)}</span></td>
            <td class="text-start">${escapeHtml(m.barang || '-')}</td>
            <td class="small">${escapeHtml(relRek)}</td>
            <td class="text-end">${escapeHtml(formatIDR(m.nominal || 0))}</td>
            <td>${escapeHtml(m.kuantitas ?? 1)}</td>
            <td class="text-end fw-bold">${escapeHtml(formatIDR(rowTotal))}</td>
            <td class="text-start small text-muted">${escapeHtml(m.keterangan || '-')}</td>
          </tr>
        `;
        })
        .join('');

      if (hasBoth) {
        const netClass = family.net >= 0 ? 'text-success' : 'text-danger';
        relatedTfoot.innerHTML = /*html*/ `
          <tr>
            <td colspan="6" class="text-end text-muted small">Total Pemasukan:</td>
            <td colspan="2" class="text-end text-success">${escapeHtml(formatIDR(family.total_in))}</td>
          </tr>
          <tr>
            <td colspan="6" class="text-end text-muted small">Total Pengeluaran:</td>
            <td colspan="2" class="text-end text-danger">-${escapeHtml(formatIDR(family.total_out))}</td>
          </tr>
          <tr style="background: color-mix(in srgb, var(--primary-color) 12%, transparent);">
            <td colspan="6" class="text-end text-uppercase fw-semibold">NET TOTAL:</td>
            <td colspan="2" class="text-end ${netClass} fs-6">${escapeHtml(formatIDR(family.net))}</td>
          </tr>
        `;
      } else {
        relatedTfoot.innerHTML = /*html*/ `
          <tr>
            <td colspan="6" class="text-end text-uppercase">TOTAL KESELURUHAN:</td>
            <td colspan="2" class="text-end text-primary fs-6">${escapeHtml(formatIDR(family.total))}</td>
          </tr>
        `;
      }

      relatedTbody.querySelectorAll('[data-related-id]').forEach((rowEl) => {
        rowEl.addEventListener(
          'click',
          () => {
            const relId = rowEl.getAttribute('data-related-id');
            if (relId && String(relId) !== String(tx.id)) {
              openDetailDialog(relId);
            }
          },
          { signal }
        );
      });

      relatedSection.style.display = 'block';
    }
  }

  function computeRowDepreciation(row) {
    if (!row?.harta || row.jenis_transaksi !== 'Pemasukan') return null;
    const susutPerMonth = Number(row.penyusutan_bunga) || 0;
    if (susutPerMonth <= 0) return null;
    const unitInit = Number(row.nominal) || 0;
    const months = Math.max(0, Math.floor((Date.now() - new Date(row.tanggal).getTime()) / (30.44 * 86400000)));
    const unitNow = Math.max(1, unitInit - susutPerMonth * months);
    const totalSusutUnit = Math.max(0, unitInit - unitNow);
    return { months, unitInit, unitNow, totalSusutUnit };
  }

  let currentLoadedRows = [];

  // Initialize DataTables 2 + Responsive
  if (window.DataTable && tableEl) {
    dtTable = new window.DataTable(tableEl, {
      dom: 'ftpl',
      pageLength: DATATABLE_PAGE_LENGTH,
      lengthMenu: DATATABLE_LENGTH_MENU,
      language: {
        lengthMenu: 'Per _MENU_ Data',
        zeroRecords: 'Tidak ada transaksi',
        infoEmpty: 'Tidak ada transaksi',
        search: '',
        paginate: {
          first: '⇚',
          last: '⇛',
          next: '⇒',
          previous: '⇐'
        }
      },
      bInfo: false,
      responsive: true,
      pageLength: 25,
      lengthMenu: [10, 25, 50, 100],
      order: [[0, 'desc']],
      columnDefs: [
        { responsivePriority: 2, targets: 0 },
        { responsivePriority: 1, targets: [1, 3, 4, 7, 8] },
        { responsivePriority: 0, targets: [2, 5] },
        { targets: 2, className: 'text-wrap' }
      ],
      columns: [
        {
          data: 'id',
          width: '5%',
          // Sort/search on the raw ID; only the displayed text is shortened.
          render: (val, type) => (type === 'display' ? escapeHtml(val ? formatRecordId(val) : '') : val)
        },
        {
          data: 'jenis_transaksi',
          orderable: false,
          render: (data, type) => {
            if (type !== 'display') return String(data || '');
            const styles = {
              Pengeluaran: { icon: 'fa-arrow-circle-down', color: 'danger' },
              Pemasukan: { icon: 'fa-arrow-circle-up', color: 'success' },
              'Pindah Buku': { icon: 'fa-exchange-alt', color: 'warning' }
            };
            const style = styles[data] || { icon: 'fa-circle', color: 'secondary' };
            const labelUpper = String(data || '').toUpperCase();
            return /*html*/ `
              <span class="badge bg-${style.color} d-none d-md-inline-block ms-1">${escapeHtml(labelUpper)}</span>
              <span class="text-${style.color} d-inline-block d-md-none ms-1 align-middle" title="${escapeHtml(labelUpper)}">
                <i class="fas ${style.icon} fs-5"></i>
              </span>
            `;
          }
        },
        {
          data: 'barang',
          title: 'Barang / Jasa',
          render: (data, type, row) => {
            if (type === 'filter' || type === 'search') {
              return [data, row.relasi_transaksi ? `trx.${row.relasi_transaksi}` : ''].filter(Boolean).join(' ');
            }
            const hartaBadge = row.harta ? '<span class="badge rounded-pill bg-danger ms-1">Properti</span>' : '';
            const penyusutanVal = Number(row.penyusutan_bunga) || 0;
            const bunga =
              penyusutanVal !== 0
                ? /*html*/ `<div class="kuitansi small fst-italic ${penyusutanVal > 0 ? 'text-success' : 'text-danger'}">Rp.${escapeHtml(penyusutanVal.toLocaleString('id-ID'))}/bln</div>`
                : '';
            const relas = row.relasi_transaksi
              ? /*html*/ `<div><a href="#/transactions?id=${encodeURIComponent(row.relasi_transaksi)}" data-jump-tx="${escapeHtml(row.relasi_transaksi)}" class="kuitansi small"><i class="fas fa-link"></i> trx.${escapeHtml(row.relasi_transaksi)}</a></div>`
              : '';
            return /*html*/ `<strong>${escapeHtml(data || '-')}${hartaBadge}</strong>${bunga}${relas}`;
          }
        },
        {
          data: null,
          render: (_d, type, row) => {
            if (type === 'filter' || type === 'search') {
              return [row.nama_rekening_sumber, row.nama_rekening_masuk].filter(Boolean).join(' ');
            }
            let html = '';
            const rsAset = Number(row.rs_aset) === 1 ? ' <small class="text-warning fas fa-coins"></small>' : '';
            if (row.nama_rekening_sumber) {
              html += /*html*/ `<div class="fw-bold text-danger"><i class="fas fa-sign-out-alt"></i>&nbsp;${escapeHtml(row.nama_rekening_sumber)}${rsAset}</div>`;
            }
            const rmAset = Number(row.rm_aset) === 1 ? ' <small class="text-warning fas fa-coins"></small>' : '';
            if (row.nama_rekening_masuk) {
              html += /*html*/ `<div class="fw-bold text-success"><i class="fas fa-sign-in-alt"></i>&nbsp;${escapeHtml(row.nama_rekening_masuk)}${rmAset}</div>`;
            }
            return html || '-';
          }
        },
        {
          data: 'nominal',
          render: (val, type, row) => {
            const dep = computeRowDepreciation(row);
            const effNominal = dep ? dep.unitNow : Number(val) || 0;
            if (type === 'sort' || type === 'type') return effNominal;
            if (type === 'filter' || type === 'search') {
              return [effNominal, effNominal.toLocaleString('id-ID'), row.mata_uang ? row.nominal_asing : '']
                .filter((v) => v !== '' && v !== null && v !== undefined)
                .join(' ');
            }
            const nomIdr = effNominal.toLocaleString('id-ID');
            if (row.mata_uang && row.mata_uang.length > 0) {
              const nomAsing = Number(row.nominal_asing || 0).toLocaleString('id-ID');
              return /*html*/ `
                <div class="nominal fw-bold text-primary">${escapeHtml(nomAsing)},- ${escapeHtml(row.mata_uang)}</div>
                <div class="small text-secondary">Rp.&nbsp;${escapeHtml(nomIdr)},-</div>
              `;
            }
            return /*html*/ `<div class="nominal fw-bold text-primary">Rp.&nbsp;${escapeHtml(nomIdr)},-</div>`;
          }
        },
        {
          data: null,
          render: (_d, type, row) => {
            const qty = Number(row.kuantitas) || 1;
            const dep = computeRowDepreciation(row);
            const effNominal = dep ? dep.unitNow : Number(row.nominal) || 0;
            const totalIdr = effNominal * qty;
            if (type === 'sort' || type === 'type') return totalIdr;
            if (type === 'filter' || type === 'search') {
              return `${totalIdr} ${totalIdr.toLocaleString('id-ID')}`;
            }
            const textColor = {
              Pengeluaran: 'danger',
              Pemasukan: 'success',
              'Pindah Buku': 'warning'
            };
            const color = textColor[row.jenis_transaksi] || 'secondary';
            const totalIdrFmt = totalIdr.toLocaleString('id-ID');
            if (row.mata_uang && row.mata_uang.length > 0) {
              const totalAsingFmt = ((Number(row.nominal_asing) || 0) * qty).toLocaleString('id-ID');
              return /*html*/ `
                <div class="nominal fw-bold text-${color}">${escapeHtml(totalAsingFmt)},- ${escapeHtml(row.mata_uang)} <span class="small">(${escapeHtml(qty)} Qty)</span></div>
                <div class="small text-secondary">Rp.&nbsp;${escapeHtml(totalIdrFmt)},-</div>
              `;
            }
            return /*html*/ `<div class="nominal fw-bold text-${color}">Rp.&nbsp;${escapeHtml(totalIdrFmt)},- <span class="small">(${escapeHtml(qty)} Qty)</span></div>`;
          }
        },
        {
          data: 'rutin',
          render: (val, type) => {
            if (type === 'filter' || type === 'search') return val ? 'Rutin' : 'Non Rutin';
            return val
              ? '<span class="badge rounded-pill bg-primary">Rutin</span>'
              : '<span class="badge rounded-pill bg-warning">Non Rutin</span>';
          }
        },
        {
          data: 'kelompok',
          render: (val, type) => {
            if (type === 'filter' || type === 'search') return String(val || '');
            return val ? escapeHtml(val) : '<span class="text-muted">-</span>';
          }
        },
        {
          data: 'tanggal',
          render: (val, type) => {
            if (type === 'sort' || type === 'type' || type === 'filter') return String(val || '');
            return escapeHtml(toDateShortMonth(val) || val || '-');
          }
        },
        {
          data: 'keterangan',
          orderable: false,
          render: (val, type, row) => {
            if (type === 'filter' || type === 'search') {
              return [val, row.review, row.attachment === 'uploading' ? 'Perlu struk' : ''].filter(Boolean).join(' ');
            }
            const attachments = parseAttachmentList(row.attachment);
            const attachBadge =
              row.attachment === 'uploading'
                ? /*html*/ `<a href="#/attachment?id=${encodeURIComponent(row.id)}" class="badge bg-warning text-dark me-1 text-decoration-none" title="Perlu struk" aria-label="Perlu struk: unggah lampiran"><i class="fas fa-upload" aria-hidden="true"></i> Perlu struk</a>`
                : attachments.length > 1
                  ? /*html*/ `<span class="badge bg-warning text-dark me-1"><i class="fas fa-paperclip"></i> ${attachments.length}</span>`
                  : attachments.length === 1
                    ? '<span class="text-warning me-1"><i class="fas fa-paperclip"></i></span>'
                    : '';
            const dep = computeRowDepreciation(row);
            const depNote = dep
              ? /*html*/ `<div class="small text-muted mt-1" style="white-space: pre-line;">[\n\tBulan: ${dep.months},\n\tTotal Susut/Unit: ${dep.totalSusutUnit.toLocaleString('en-US')},\n\tNilai Awal Buku: ${dep.unitInit.toLocaleString('en-US')}\n]</div>`
              : '';
            return /*html*/ `
              <div class="small w-lg-50 text-wrap line-clamp-4">${attachBadge}${escapeHtml(val || '')}${depNote}</div>
              <div class="small w-lg-50 text-wrap line-clamp-4 text-secondary">${escapeHtml(row.review || '')}</div>
            `;
          }
        }
      ],
      initComplete() {
        const input = container.querySelector('#FormatTable_wrapper .dt-search input');
        if (input) {
          input.placeholder = 'Cari Disini...';
          const searchIcon = document.createElement('i');
          searchIcon.className = 'fas fa-search flex-shrink-0';
          searchIcon.style.color = 'var(--primary-color)';
          searchIcon.setAttribute('aria-hidden', 'true');
          input.parentElement?.prepend(searchIcon);

          const resetBtn = document.createElement('button');
          resetBtn.type = 'button';
          resetBtn.id = 'tx-reset-btn';
          resetBtn.className = 'btn btn-sm text-primary flex-shrink-0 p-1';
          resetBtn.title = 'Reset filter & urutan';
          resetBtn.innerHTML = '<i class="fas fa-redo"></i>';
          resetBtn.addEventListener(
            'click',
            () => {
              const typeSelect = tableEl.querySelector('thead select');
              if (typeSelect) typeSelect.value = '';
              dtTable
                ?.clear()
                .rows.add(currentLoadedRows)
                .search('')
                .columns()
                .search('')
                .order([[0, 'desc']])
                .page.len(25)
                .draw();
            },
            { signal }
          );
          input.parentElement?.append(resetBtn);

          const tableContainer = container.querySelector('#tx-table-container');
          const expandBtn = document.createElement('button');
          expandBtn.type = 'button';
          expandBtn.id = 'tx-expand-btn';
          expandBtn.className = 'btn btn-sm text-primary flex-shrink-0 p-1 d-none d-md-inline-flex align-items-center';
          const applyWideState = (isWide) => {
            if (!tableContainer) return;
            tableContainer.className = isWide ? 'container-fluid px-md-4' : 'container';
            expandBtn.title = isWide ? 'Kecilkan lebar tabel' : 'Perlebar tabel (Full width)';
            expandBtn.innerHTML = isWide ? '<i class="fas fa-compress-alt"></i>' : '<i class="fas fa-expand-alt"></i>';
            expandBtn.setAttribute('aria-pressed', String(isWide));
          };
          applyWideState(localStorage.getItem('aruslog_tx_table_wide') === '1');
          expandBtn.addEventListener(
            'click',
            () => {
              const nextWide = tableContainer?.classList.contains('container');
              localStorage.setItem('aruslog_tx_table_wide', nextWide ? '1' : '0');
              applyWideState(Boolean(nextWide));
              dtTable?.columns.adjust();
              dtTable?.responsive?.recalc();
            },
            { signal }
          );
          input.parentElement?.append(expandBtn);
        }

        const column = this.api().column(1);
        const select = document.createElement('select');
        select.className = 'form-select form-select-sm bg-transparent fw-bold mx-auto border-0 shadow-none text-white';
        select.style.minWidth = '112px';
        select.style.width = 'auto';
        select.style.cursor = 'pointer';
        select.innerHTML = [
          '<option value="" class="fw-semibold">Semua Tipe</option>',
          ...JENIS_TRANSAKSI.map(
            (x) => /*html*/ `<option value="${escapeHtml(x)}" class="fw-semibold">${escapeHtml(x)}</option>`
          )
        ].join('');
        select.addEventListener(
          'change',
          function () {
            column.search(this.value).draw();
          },
          { signal }
        );
        column.header().replaceChildren(select);
      },
      createdRow(rowEl, rowData) {
        rowEl.setAttribute('data-tx-id', String(rowData.id));
        rowEl.style.cursor = 'pointer';
        rowEl.setAttribute('title', 'Klik 2x untuk membuka');
        const cells = rowEl.querySelectorAll('td');
        cells.forEach((td, index) => {
          const label = index === 1 ? 'Jenis Transaksi' : this.api().column(index).header().textContent;
          td.setAttribute('data-label', label);
        });
      }
    });
  }

  async function refreshDashboard() {
    if (signal.aborted) return;

    try {
      let accounts;
      let rows;
      let cashFlowRows;
      let hartaSaldoRow;
      let isHartaAccount = false;

      if (!filterRekeningId) {
        [accounts, rows, cashFlowRows] = await Promise.all([
          rekeningModel.getAll(),
          transaksiModel.filter({ startDate, endDate, limit: null }),
          transaksiModel.cashFlowGraph(startDate, endDate)
        ]);
        hartaSaldoRow = null;
      } else {
        accounts = await rekeningModel.getAll();
        if (signal.aborted) return;

        const targetAcc = (accounts || []).find((a) => String(a.id) === String(filterRekeningId));
        isHartaAccount = Boolean(targetAcc?.harta);
        const effStart = isHartaAccount ? undefined : startDate;
        const effEnd = isHartaAccount ? undefined : endDate;

        [rows, cashFlowRows, hartaSaldoRow] = await Promise.all([
          transaksiModel.filter({
            startDate: effStart,
            endDate: effEnd,
            rekening: filterRekeningId,
            limit: null
          }),
          isHartaAccount
            ? Promise.resolve([])
            : transaksiModel.rekeningCashFlowGraph(startDate, endDate, filterRekeningId),
          isHartaAccount ? rekeningModel.getSaldoHarta(filterRekeningId) : Promise.resolve(null)
        ]);
      }

      if (signal.aborted) return;

      const selectedAccount = filterRekeningId
        ? (accounts || []).find((a) => String(a.id) === String(filterRekeningId))
        : null;

      const dateRangeCol = container.querySelector('#date-range-col');
      const chartCashflowCol = container.querySelector('#chart-cashflow-col');
      const chartTreemapCol = container.querySelector('#chart-treemap-col');
      if (dateRangeCol) dateRangeCol.classList.toggle('d-none', isHartaAccount);
      if (chartCashflowCol) chartCashflowCol.classList.toggle('d-none', isHartaAccount);
      if (chartTreemapCol) chartTreemapCol.classList.toggle('d-none', isHartaAccount);

      if (saldoLabelEl) {
        saldoLabelEl.textContent = selectedAccount ? selectedAccount.nama : 'Semua Rekening';
      }

      const labelInEl = container.querySelector('#label-pemasukan');
      const labelOutEl = container.querySelector('#label-pengeluaran');
      const labelNetEl = container.querySelector('#label-net');

      if (isHartaAccount) {
        const soldQtyMap = new Map();
        for (const r of rows || []) {
          if (r.harta && r.jenis_transaksi === 'Pengeluaran' && r.relasi_transaksi) {
            const relId = Number(r.relasi_transaksi);
            soldQtyMap.set(relId, (soldQtyMap.get(relId) || 0) + (Number(r.kuantitas) || 1));
          }
        }
        let totalNilaiAwal = 0;
        let totalSusut = 0;
        let totalNilaiSekarang = 0;
        const nowMs = Date.now();
        for (const r of rows || []) {
          if (!r.harta || r.jenis_transaksi !== 'Pemasukan') continue;
          const totalQty = Number(r.kuantitas) || 1;
          const sisaQty = Math.max(0, totalQty - (soldQtyMap.get(Number(r.id)) || 0));
          if (sisaQty <= 0) continue;
          const unitInit = Number(r.nominal) || 0;
          const susutPerMonth = Number(r.penyusutan_bunga) || 0;
          const months = Math.max(0, Math.floor((nowMs - new Date(r.tanggal).getTime()) / (30.44 * 86400000)));
          const unitNow = Math.max(1, unitInit - susutPerMonth * months);
          totalNilaiAwal += unitInit * sisaQty;
          totalNilaiSekarang += unitNow * sisaQty;
          totalSusut += Math.max(0, unitInit - unitNow) * sisaQty;
        }
        const finalHartaSaldo = Number(hartaSaldoRow?.saldo ?? totalNilaiSekarang) || 0;
        if (labelInEl) labelInEl.innerHTML = '<i class="fas fa-tag text-success me-1"></i>Nilai Perolehan';
        if (labelOutEl) labelOutEl.innerHTML = '<i class="fas fa-arrow-trend-down text-danger me-1"></i>Penyusutan';
        if (labelNetEl) labelNetEl.innerHTML = '<i class="fas fa-gem text-primary me-1"></i>Nilai Kini';
        textSaldoEl.textContent = formatIDR(finalHartaSaldo);
        textPemasukanEl.textContent = formatIDR(totalNilaiAwal);
        textPengeluaranEl.textContent = formatIDR(totalSusut);
        textNetEl.textContent = formatIDR(finalHartaSaldo);
      } else {
        const liquidSaldo = selectedAccount
          ? Number(selectedAccount.saldo) || 0
          : (accounts || []).filter((a) => a.aktif && !a.harta).reduce((acc, a) => acc + (Number(a.saldo) || 0), 0);

        let totalPemasukan = 0;
        let totalPengeluaran = 0;
        for (const r of cashFlowRows || []) {
          const amt = Number(r.trans) || 0;
          if (r.jenis_transaksi === 'Pemasukan') totalPemasukan += amt;
          else if (r.jenis_transaksi === 'Pengeluaran') totalPengeluaran += amt;
        }

        textSaldoEl.textContent = formatIDR(liquidSaldo);
        textPemasukanEl.textContent = formatIDR(totalPemasukan);
        textPengeluaranEl.textContent = formatIDR(totalPengeluaran);
        textNetEl.textContent = formatIDR(totalPemasukan - totalPengeluaran);
      }

      currentLoadedRows = rows || [];

      if (!isHartaAccount) {
        renderCashFlowChart(chartCashflowEl, cashFlowRows, startDate, endDate, (dateStr) => {
          const matched = currentLoadedRows.filter((r) => String(r.tanggal || '') === dateStr);
          dtTable?.clear().rows.add(matched).search('').columns().search('').draw(false);
          tableEl?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        });
        renderCashflowSankey(chartCompsEl, rows, (info) => {
          if (!info) return;
          const matchNode = (r, nodeId, nodeName) => {
            if (!nodeId) return false;
            if (nodeId.startsWith('in:'))
              return !r.harta && r.jenis_transaksi === 'Pemasukan' && (r.kelompok || 'Pemasukan') === nodeName;
            if (nodeId.startsWith('out:'))
              return !r.harta && r.jenis_transaksi === 'Pengeluaran' && (r.kelompok || 'Pengeluaran') === nodeName;
            if (nodeId.startsWith('acc:'))
              return !r.harta && (r.nama_rekening_sumber === nodeName || r.nama_rekening_masuk === nodeName);
            return false;
          };
          const matched = currentLoadedRows.filter((r) => {
            if (info.isNode) return matchNode(r, info.id, info.name);
            if (info.fromId?.startsWith('in:') && info.toId?.startsWith('acc:')) {
              return (
                !r.harta &&
                r.jenis_transaksi === 'Pemasukan' &&
                (r.kelompok || 'Pemasukan') === info.fromName &&
                r.nama_rekening_masuk === info.toName
              );
            }
            if (info.fromId?.startsWith('acc:') && info.toId?.startsWith('out:')) {
              return (
                !r.harta &&
                r.jenis_transaksi === 'Pengeluaran' &&
                r.nama_rekening_sumber === info.fromName &&
                (r.kelompok || 'Pengeluaran') === info.toName
              );
            }
            if (info.fromId?.startsWith('acc:') && info.toId?.startsWith('acc:')) {
              return (
                !r.harta &&
                r.jenis_transaksi === 'Pindah Buku' &&
                ((r.nama_rekening_sumber === info.fromName && r.nama_rekening_masuk === info.toName) ||
                  (r.nama_rekening_sumber === info.toName && r.nama_rekening_masuk === info.fromName))
              );
            }
            return false;
          });
          dtTable?.clear().rows.add(matched).search('').columns().search('').draw(false);
          tableEl?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        });
      }

      if (dtTable) {
        await new Promise((resolve) => requestAnimationFrame(resolve));
        if (signal.aborted) return;
        dtTable.clear().rows.add(currentLoadedRows).draw(false);
        dtTable.responsive?.recalc();
      }
    } catch (err) {
      console.error('Gagal memuat dashboard transaksi:', err);
      showAlert(err?.message || 'Gagal memuat dashboard transaksi.', 'danger');
    }
  }

  // Flatpickr date range
  if (window.flatpickr && startInput && endInput) {
    const plugins = window.rangePlugin ? [new window.rangePlugin({ input: endInput })] : [];
    flatpickrInstance = window.flatpickr(startInput, {
      disableMobile: true,
      plugins,
      maxDate: 'today',
      dateFormat: 'd M Y',
      defaultDate: dateRange,
      onReady(_dates, _str, fp) {
        attachDateRangePresets(fp, (start, end) => {
          startDate = formatDBDate(start);
          endDate = formatDBDate(end);
          refreshDashboard();
        });
      },
      onChange(selectedDates) {
        if (!selectedDates || selectedDates.length === 0) return;
        const start = selectedDates[0];
        const end = selectedDates[1] || start;
        startDate = formatDBDate(start);
        endDate = formatDBDate(end);
        if (selectedDates.length === 2 || plugins.length === 0) {
          setSessionDateRange(startDate, endDate);
          refreshDashboard();
        }
      }
    });
  }

  // Double click row -> open <dialog> (and [data-jump-tx] click)
  const tbodyEl = tableEl?.querySelector('tbody');
  tbodyEl?.addEventListener(
    'click',
    (e) => {
      const jumpEl = e.target.closest('[data-jump-tx]');
      if (jumpEl) {
        e.preventDefault();
        e.stopPropagation();
        const jumpId = jumpEl.getAttribute('data-jump-tx');
        if (jumpId) openDetailDialog(jumpId);
      }
    },
    { signal }
  );

  tbodyEl?.addEventListener(
    'dblclick',
    (e) => {
      if (e.target.closest('a, button, input, td.dtr-control')) return;
      const rowEl = e.target.closest('tr[data-tx-id]');
      if (!rowEl) return;
      const txId = rowEl.getAttribute('data-tx-id');
      if (txId) openDetailDialog(txId, rowEl);
    },
    { signal }
  );

  editLinkEl?.addEventListener('click', () => MODAL?.close(), { signal });

  // Inline review & attachment submit inside <dialog>
  FORM?.addEventListener(
    'submit',
    async (e) => {
      e.preventDefault();
      if (!currentDialogTx) return;

      const submitBtn = FORM.record;
      submitBtn.disabled = true;
      submitBtn.value = 'Menyimpan...';

      try {
        const files = Array.from(modalAttachmentInput?.files || []);
        const uploadedNames = [];
        for (const file of files) {
          const savedName = await uploadAttachment(generateAttachmentFilename(file.name), file);
          uploadedNames.push(savedName);
        }

        const existing = parseAttachmentList(currentDialogTx.attachment);
        const merged = [...existing, ...uploadedNames];
        const attachmentValue = merged.length === 0 ? null : merged.length === 1 ? merged[0] : JSON.stringify(merged);

        await transaksiModel.updateTransaksi(currentDialogTx.id, {
          jenis_transaksi: currentDialogTx.jenis_transaksi,
          harta: Boolean(currentDialogTx.harta),
          rutin: Boolean(currentDialogTx.rutin),
          barang: currentDialogTx.barang,
          kelompok: currentDialogTx.kelompok ?? null,
          rekening_sumber: currentDialogTx.rekening_sumber ?? null,
          rekening_masuk: currentDialogTx.rekening_masuk ?? null,
          nominal: Number(currentDialogTx.nominal ?? 0),
          nominal_asing: Number(currentDialogTx.nominal_asing ?? 0),
          kuantitas: Number(currentDialogTx.kuantitas ?? 1),
          penyusutan_bunga: Number(currentDialogTx.penyusutan_bunga ?? 0),
          tanggal: currentDialogTx.tanggal,
          relasi_transaksi: currentDialogTx.relasi_transaksi ?? null,
          attachment: attachmentValue,
          keterangan: currentDialogTx.keterangan ?? null,
          review: FORM.review.value.trim() || null
        });

        window.dispatchEvent(
          new CustomEvent('aruslog:db-updated', { detail: { source: 'review', id: currentDialogTx.id } })
        );
        showAlert('Review & lampiran berhasil disimpan.', 'success');
        MODAL.close();
        await refreshDashboard();
      } catch (err) {
        console.error('Gagal menyimpan review:', err);
        showAlert(err?.message || 'Gagal menyimpan review & lampiran.', 'danger');
      } finally {
        submitBtn.disabled = false;
        submitBtn.value = 'Simpan Review & Lampiran';
      }
    },
    { signal }
  );

  disposeHartaBtn?.addEventListener(
    'click',
    async () => {
      if (!currentDialogTx) return;
      const tx = currentDialogTx;
      const sisaQty = Math.max(0, Number(disposeHartaBtn.dataset.sisaQty || tx.kuantitas || 1));
      if (sisaQty <= 0) return;

      const dep = computeRowDepreciation(tx);
      const effNom = dep ? dep.unitNow : Number(tx.nominal) || 0;

      let action = 'sell';
      if (window.Swal?.fire) {
        const choice = await window.Swal.fire({
          title: 'Hapus / Jual Aset',
          html: /*html*/ `<div class="text-start small">Pilih tindakan untuk <strong>${escapeHtml(tx.barang || 'Aset')}</strong> (sisa <strong>${sisaQty} Qty</strong>):<br><br><strong>Dijual:</strong> Catat hasil penjualan masuk ke rekening kas.<br><strong>Hapus Tanpa Dijual:</strong> Keluarkan dari aset harta (rusak/hilang/dihapusbukukan).</div>`,
          icon: 'question',
          target: '#tx-detail-dialog',
          showDenyButton: true,
          showCancelButton: true,
          confirmButtonText: 'Dijual',
          denyButtonText: 'Hapus Tanpa Dijual',
          cancelButtonText: 'Batal',
          confirmButtonColor: '#04a5e5',
          denyButtonColor: '#dc3545'
        });
        if (choice.isConfirmed) action = 'sell';
        else if (choice.isDenied) action = 'writeoff';
        else return;
      }

      if (action === 'sell') {
        MODAL.close();
        window.location.hash = `#/record?sell_harta=${encodeURIComponent(tx.id)}`;
        return;
      }

      let qtyToDispose = sisaQty;
      if (sisaQty > 1 && window.Swal?.fire) {
        const qtyPrompt = await window.Swal.fire({
          title: 'Jumlah Unit Dihapus',
          input: 'number',
          inputValue: sisaQty,
          inputAttributes: { min: 1, max: sisaQty, step: 1 },
          target: '#tx-detail-dialog',
          showCancelButton: true,
          confirmButtonText: 'Hapus Aset',
          cancelButtonText: 'Batal',
          confirmButtonColor: '#dc3545',
          inputValidator: (val) => {
            const n = Number(val);
            if (!Number.isFinite(n) || n <= 0 || n > sisaQty) {
              return `Masukkan jumlah antara 1 dan ${sisaQty}`;
            }
            return null;
          }
        });
        if (!qtyPrompt.isConfirmed) return;
        qtyToDispose = Number(qtyPrompt.value);
      }

      try {
        await transaksiModel.insertTransaksi({
          jenis_transaksi: 'Pengeluaran',
          harta: true,
          rutin: false,
          barang: tx.barang || 'Penghapusan Aset',
          kelompok: tx.kelompok || null,
          rekening_sumber: tx.rekening_masuk,
          rekening_masuk: null,
          nominal: effNom,
          nominal_asing: 0,
          kuantitas: qtyToDispose,
          penyusutan_bunga: 0,
          tanggal: formatDBDate(new Date()),
          relasi_transaksi: tx.id,
          attachment: null,
          keterangan: 'Penghapusan aset tanpa dijual',
          review: null
        });
        MODAL.close();
        showAlert(`Aset "${tx.barang}" (${qtyToDispose} Qty) berhasil dihapusbukukan.`, 'success');
        await refreshDashboard();
      } catch (err) {
        showAlert(err?.message || 'Gagal menghapus aset.', 'danger');
      }
    },
    { signal }
  );

  deleteBtnEl?.addEventListener(
    'click',
    async () => {
      if (!currentDialogTx) return;

      let confirmed = false;
      if (window.Swal?.fire) {
        const result = await window.Swal.fire({
          title: `Hapus ${MODAL.querySelector('#dialog-title').textContent}..?`,
          text: 'Tindakan ini tidak bisa dikembalikan',
          icon: 'warning',
          target: '#tx-detail-dialog',
          showCancelButton: true,
          confirmButtonColor: '#d20f39',
          confirmButtonText: 'Ya, Hapus',
          cancelButtonText: 'Batal'
        });
        confirmed = Boolean(result.isConfirmed);
      } else {
        confirmed = window.confirm(`Hapus transaksi #${formatRecordId(currentDialogTx.id)}?`);
      }

      if (!confirmed) return;

      try {
        await transaksiModel.deleteTransaksi(currentDialogTx.id);
        MODAL.close();
        showAlert('Transaksi berhasil dihapus.', 'success');
        await refreshDashboard();
      } catch (err) {
        console.error('Gagal menghapus transaksi:', err);
        showAlert(err?.message || 'Gagal menghapus transaksi.', 'danger');
      }
    },
    { signal }
  );

  dbUpdatedHandler = () => {
    refreshDashboard();
  };
  window.addEventListener('aruslog:db-updated', dbUpdatedHandler);

  await refreshDashboard();

  const deepLinkId = params?.get('id') || params?.get('relasi');
  if (deepLinkId && !signal.aborted) {
    openDetailDialog(deepLinkId);
  }
}

export function unmount() {
  cleanupResources();
}
