import {
  escapeHtml,
  formatIDR,
  formatDBDate,
  showAlert,
  attachDateRangePresets,
  getSessionDateRange,
  setSessionDateRange,
  ensureSlimSelect
} from '../utils.js';
import * as transaksiModel from '../models/transaksi.js';
import { db } from '../db/client.js';

const PRESET_STORAGE_KEY = 'aruslog_analisis_presets_v1';
const CSV_COLS = [
  'id',
  'tanggal',
  'jenis_transaksi',
  'harta',
  'barang',
  'rekening_sumber',
  'nama_rekening_sumber',
  'rekening_masuk',
  'nama_rekening_masuk',
  'nominal',
  'nominal_asing',
  'kuantitas',
  'penyusutan_bunga',
  'rutin',
  'kelompok',
  'relasi_transaksi',
  'attachment',
  'keterangan',
  'review',
  'created_at'
];

const quoteCSV = (v) => {
  if (v === null || v === undefined) return '';
  const s = String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

function formatCsvStamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function downloadCsvBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = Object.assign(document.createElement('a'), { href: url, download: filename, style: 'display:none' });
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
const DEFAULT_CHART_TARGET = 'chart';
const STYLE_ID = 'aruslog-analisis-styles';
const ANALISIS_CSS = `
  .analisis-title {
    color: var(--primary-color);
    font-family: var(--font-head);
  }
  .analisis-card {
    border: 1px solid var(--bs-border-color);
    border-radius: 1rem;
    background-color: var(--bs-card-bg);
    box-shadow: 0 2px 10px color-mix(in srgb, var(--shadow-color, var(--black-color)) 8%, transparent);
  }
  .analisis-btn-primary {
    background-color: var(--primary-color);
    color: var(--white-color);
    border: none;
  }
  .analisis-btn-primary:hover,
  .analisis-btn-primary:focus {
    background-color: var(--primary-color-alt);
    color: var(--white-color);
  }
  .analisis-btn-primary:disabled {
    background-color: var(--primary-color);
    color: var(--white-color);
    opacity: 0.6;
  }
  .analisis-btn-outline {
    background-color: transparent;
    color: var(--primary-color);
    border: 1.5px solid var(--primary-color);
  }
  .analisis-btn-outline:hover,
  .analisis-btn-outline:focus {
    background-color: color-mix(in srgb, var(--primary-color) 10%, transparent);
    color: var(--primary-color-alt);
  }
  .analisis-btn-outline:disabled {
    color: var(--primary-color);
    border-color: var(--primary-color);
    opacity: 0.5;
  }
  .analisis-btn-danger {
    background-color: transparent;
    color: var(--red-color);
    border: 1.5px solid var(--red-color);
  }
  .analisis-btn-danger:hover,
  .analisis-btn-danger:focus {
    background-color: var(--red-color);
    color: var(--white-color);
  }
  .analisis-btn-danger:disabled {
    color: var(--red-color);
    border-color: var(--red-color);
    opacity: 0.5;
  }
  .analisis-status-bar {
    background: color-mix(in srgb, var(--primary-color) 8%, transparent);
    border: 1px solid color-mix(in srgb, var(--primary-color) 20%, transparent);
    border-radius: 0.75rem;
    padding: 0.6rem 0.85rem;
  }
`;
const WEBMCP_ANALISIS_TOOL_NAMES = ['get_raw_transactions', 'transform_data', 'update_chart_config', 'delete_chart'];

let isMounted = false;
let rootContainer = null;
let datePicker = null;
let presetSlimSelect = null;
let kelompokChart = null;
let treemapChart = null;
let rutinChart = null;
let dailyTrendChart = null;
let viewAbortController = null;

let currentStartDate = '';
let currentEndDate = '';

// Dynamic WebMCP chart engine state
let currentRawData = [];
let currentGraphData = null;
let lastTransformCode = null;
let dynamicCharts = {}; // containerId -> { target, code, optionsBuilder, options, instance }

function getDefaultMonthRange() {
  const now = new Date();
  const firstOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
  return {
    start: formatDBDate(firstOfMonth),
    end: formatDBDate(now)
  };
}

function isValidYmdDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value.trim())) {
    return false;
  }
  const [y, m, d] = value.trim().split('-').map(Number);
  const parsed = new Date(Date.UTC(y, m - 1, d));
  return (
    !Number.isNaN(parsed.getTime()) &&
    parsed.getUTCFullYear() === y &&
    parsed.getUTCMonth() === m - 1 &&
    parsed.getUTCDate() === d
  );
}

function getRowAmount(row) {
  const nominal = Number(row.nominal) || 0;
  const qty = row.kuantitas !== null && row.kuantitas !== undefined ? Number(row.kuantitas) : 1;
  return nominal * (Number.isFinite(qty) ? qty : 1);
}

function mapRawRow(row) {
  const nominal = Number(row.nominal) || 0;
  const rawQty = row.kuantitas !== null && row.kuantitas !== undefined ? Number(row.kuantitas) : 1;
  const kuantitas = Number.isFinite(rawQty) ? rawQty : 1;
  const total = nominal * kuantitas;

  let rekening = '';
  if (row.jenis_transaksi === 'Pindah Buku') {
    rekening = [row.nama_rekening_sumber, row.nama_rekening_masuk].filter(Boolean).join(' -> ');
  } else if (row.jenis_transaksi === 'Pemasukan') {
    rekening = row.nama_rekening_masuk || row.nama_rekening_sumber || '';
  } else {
    rekening = row.nama_rekening_sumber || row.nama_rekening_masuk || '';
  }

  return {
    id: row.id,
    jenis_transaksi: row.jenis_transaksi || '',
    barang: row.barang || '',
    rekening,
    nominal,
    kuantitas,
    total,
    rutin: Boolean(row.rutin),
    kelompok: row.kelompok || '',
    tanggal: row.tanggal || '',
    keterangan: row.keterangan || ''
  };
}

function destroyCharts() {
  for (const chart of [kelompokChart, treemapChart, rutinChart, dailyTrendChart]) {
    if (chart) {
      try {
        chart.destroy();
      } catch {
        // Ignore Highcharts destroy errors
      }
    }
  }
  kelompokChart = null;
  treemapChart = null;
  rutinChart = null;
  dailyTrendChart = null;
}

function renderKelompokTreemap(compsRows) {
  const containerEl = rootContainer?.querySelector('#analisis-treemap-chart');
  if (!containerEl || !window.Highcharts) return;
  const data = (compsRows || [])
    .map((r) => ({
      name: String(r.name || 'Lainnya'),
      value: Number(r.value) || 0,
      color: r.color || '#f44336aa'
    }))
    .filter((p) => p.value > 0);
  if (data.length === 0) {
    containerEl.innerHTML =
      '<div class="text-muted text-center py-5 small">Tidak ada data pengeluaran pada rentang ini.</div>';
    return;
  }
  treemapChart = window.Highcharts.chart(containerEl, {
    chart: { type: 'treemap', backgroundColor: 'transparent', plotBackgroundColor: 'transparent', height: 340 },
    credits: { enabled: false },
    tooltip: { pointFormat: '<b>{point.name}</b>: Rp {point.value:,.0f}' },
    series: [
      {
        type: 'treemap',
        layoutAlgorithm: 'squarified',
        data
      }
    ],
    title: false
  });
}

function containerIdFor(target) {
  const t = (target && String(target).trim()) || DEFAULT_CHART_TARGET;
  if (t === DEFAULT_CHART_TARGET) return DEFAULT_CHART_TARGET;
  const safe = t
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return `chart-${safe || 'extra'}`;
}

function getChartsContainerEl() {
  return rootContainer?.querySelector('#charts-container') || null;
}

function getOrCreateChartContainer(target) {
  const container = getChartsContainerEl();
  const id = containerIdFor(target);
  if (!container) return id;

  let el = container.querySelector(`#${CSS.escape(id)}`);
  if (!el) {
    el = document.createElement('div');
    el.id = id;
    if (id !== DEFAULT_CHART_TARGET) {
      el.className = 'mt-3';
    }
    container.appendChild(el);
  }
  return id;
}

function removeChartContainer(id) {
  const container = getChartsContainerEl();
  if (!container) return;
  const el = container.querySelector(`#${CSS.escape(id)}`);
  if (!el) return;
  if (id === DEFAULT_CHART_TARGET) {
    el.innerHTML = '';
  } else {
    el.remove();
  }
}

function resetChartsContainer() {
  const container = getChartsContainerEl();
  if (!container) return;
  container.innerHTML = `<div id="${DEFAULT_CHART_TARGET}"></div>`;
}

function destroyDynamicCharts({ resetDom = false } = {}) {
  for (const id of Object.keys(dynamicCharts)) {
    const entry = dynamicCharts[id];
    if (entry?.instance) {
      try {
        entry.instance.destroy();
      } catch {
        // Ignore Highcharts destroy errors
      }
    }
  }
  dynamicCharts = {};
  if (resetDom) {
    resetChartsContainer();
  }
}

function destroyDatePicker() {
  if (datePicker) {
    try {
      datePicker.destroy();
    } catch {
      // Ignore Flatpickr destroy errors
    }
    datePicker = null;
  }
}

function setAiStatus(text, isError = false) {
  const statusEl = rootContainer?.querySelector('#analisis-ai-status');
  if (!statusEl) return;
  statusEl.textContent = text;
  statusEl.classList.toggle('text-danger', Boolean(isError));
  statusEl.classList.toggle('text-muted', !isError);
}

function updatePresetButtons() {
  const selectEl = rootContainer?.querySelector('#preset-select');
  const loadBtn = rootContainer?.querySelector('#preset-load');
  const deleteBtn = rootContainer?.querySelector('#preset-delete');
  const saveBtn = rootContainer?.querySelector('#preset-save');

  const hasSelection = Boolean(selectEl?.value);
  if (loadBtn) loadBtn.disabled = !hasSelection;
  if (deleteBtn) deleteBtn.disabled = !hasSelection;
  if (saveBtn) saveBtn.disabled = Object.keys(dynamicCharts).length === 0;
}

function renderLog() {
  const logEl = rootContainer?.querySelector('#analisis-transform-log');
  if (!logEl) return;

  const ids = Object.keys(dynamicCharts);
  if (ids.length === 0) {
    logEl.textContent = lastTransformCode
      ? `// Step 2: transform_data (belum dipakai di grafik manapun)\n${lastTransformCode.trim()}`
      : 'Belum ada transformasi yang dijalankan.';
    return;
  }

  logEl.textContent = ids
    .map((id) => {
      const c = dynamicCharts[id];
      const parts = [`// Grafik "${c.target}" (#${id})`];
      if (c.code) {
        parts.push(`// Step 2: transform_data\n${c.code.trim()}`);
      }
      parts.push(
        c.optionsBuilder
          ? `// Step 3: update_chart_config (optionsBuilder, auto-refresh aktif)\n${c.optionsBuilder.trim()}`
          : `// Step 3: update_chart_config (options statis, tidak auto-refresh)\n${JSON.stringify(c.options, null, 2)}`
      );
      return parts.join('\n');
    })
    .join('\n\n---\n\n');
}

const PRESET_SETTING_KEY = 'analisis_presets';
let presetCache = {};

function parsePresetJson(raw) {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

// Presets live in the PENGATURAN table so .sqlite export/import and Drive sync carry them.
async function loadPresets() {
  try {
    const row = await db.queryOne('SELECT nilai FROM PENGATURAN WHERE kunci = ?', [PRESET_SETTING_KEY]);
    presetCache = parsePresetJson(row?.nilai);

    // One-time move from the old per-browser localStorage key
    const legacy = parsePresetJson(localStorage.getItem(PRESET_STORAGE_KEY));
    if (Object.keys(legacy).length > 0) {
      presetCache = { ...legacy, ...presetCache };
      await writePresets(presetCache);
      localStorage.removeItem(PRESET_STORAGE_KEY);
    }
  } catch (err) {
    console.error('Failed loading analisis presets:', err);
    presetCache = {};
  }
}

async function writePresets(presets) {
  await db.run(
    `INSERT INTO PENGATURAN (kunci, nilai, updated_at) VALUES (?, ?, datetime('now', 'localtime'))
     ON CONFLICT(kunci) DO UPDATE SET nilai = excluded.nilai, updated_at = excluded.updated_at`,
    [PRESET_SETTING_KEY, JSON.stringify(presets)]
  );
}

function getPresets() {
  return { ...presetCache };
}

function savePresets(presets) {
  presetCache = { ...presets };
  writePresets(presetCache).catch((err) => {
    console.error('Failed saving analisis presets:', err);
    showAlert(`Gagal menyimpan preset: ${err.message || err}`, 'danger');
  });
}

function refreshPresetSelect(selectedName = '') {
  const selectEl = rootContainer?.querySelector('#preset-select');
  if (!selectEl) return;

  const presets = getPresets();
  const names = Object.keys(presets);
  selectEl.innerHTML =
    '<option value="">Preset tersimpan...</option>' +
    names.map((name) => /*html*/ `<option value="${escapeHtml(name)}">${escapeHtml(name)}</option>`).join('');

  if (selectedName && Object.hasOwn(presets, selectedName)) {
    selectEl.value = selectedName;
  }
  if (presetSlimSelect) {
    presetSlimSelect.setData([
      { text: 'Preset tersimpan...', value: '', placeholder: true },
      ...names.map((name) => ({ text: name, value: name }))
    ]);
    presetSlimSelect.setSelected(selectedName && Object.hasOwn(presets, selectedName) ? selectedName : '', false);
  }
  updatePresetButtons();
}

function refreshDynamicCharts() {
  if (!window.Highcharts) return 0;

  let refreshed = 0;
  for (const id of Object.keys(dynamicCharts)) {
    const c = dynamicCharts[id];
    if (!c || !c.optionsBuilder) continue;

    try {
      const graphData = c.code ? new Function('rawData', c.code)(currentRawData) : null;
      if (c.code) {
        currentGraphData = graphData;
      }
      const options = new Function('graphData', 'rawData', c.optionsBuilder)(graphData, currentRawData);
      if (!options || typeof options !== 'object') {
        throw new Error('optionsBuilder harus mengembalikan objek Highcharts.Options.');
      }
      const targetId = getOrCreateChartContainer(c.target);
      try {
        c.instance?.destroy();
      } catch {
        // Ignore Highcharts destroy errors
      }
      c.instance = window.Highcharts.chart(targetId, options);
      c.options = options;
      refreshed += 1;
    } catch (err) {
      setAiStatus(`Gagal memperbarui grafik "${c.target}" setelah ganti tanggal: ${err.message || err}`, true);
    }
  }

  if (refreshed > 0) {
    renderLog();
  }
  return refreshed;
}

async function promptPresetName() {
  if (window.Swal && typeof window.Swal.fire === 'function') {
    const result = await window.Swal.fire({
      title: 'Simpan Preset Grafik',
      input: 'text',
      inputLabel: 'Nama preset',
      inputPlaceholder: 'Misal: Ringkasan Bulanan',
      showCancelButton: true,
      confirmButtonText: 'Simpan',
      cancelButtonText: 'Batal',
      inputValidator: (value) => {
        if (!value || !String(value).trim()) {
          return 'Nama preset tidak boleh kosong.';
        }
        return null;
      }
    });
    if (!result.isConfirmed) return null;
    return String(result.value || '').trim();
  }

  const raw = window.prompt('Nama preset:');
  if (raw === null) return null;
  return String(raw).trim();
}

async function confirmPresetDelete(name) {
  if (window.Swal && typeof window.Swal.fire === 'function') {
    const result = await window.Swal.fire({
      title: 'Hapus Preset?',
      text: `Hapus preset "${name}"?`,
      icon: 'warning',
      showCancelButton: true,
      confirmButtonText: 'Hapus',
      cancelButtonText: 'Batal',
      confirmButtonColor: '#d20f39'
    });
    return Boolean(result.isConfirmed);
  }
  return window.confirm(`Hapus preset "${name}"?`);
}

async function handlePresetSave() {
  const ids = Object.keys(dynamicCharts);
  if (ids.length === 0) return;

  const name = await promptPresetName();
  if (!name) return;

  const presets = getPresets();
  presets[name] = {
    charts: ids.map((id) => ({
      target: dynamicCharts[id].target,
      code: dynamicCharts[id].code,
      optionsBuilder: dynamicCharts[id].optionsBuilder,
      options: dynamicCharts[id].options
    }))
  };
  savePresets(presets);
  refreshPresetSelect(name);
  setAiStatus(`Preset "${name}" disimpan (${ids.length} grafik).`);
}

function handlePresetLoad() {
  const selectEl = rootContainer?.querySelector('#preset-select');
  const name = selectEl?.value;
  if (!name) return;

  if (!window.Highcharts) {
    setAiStatus('Highcharts tidak tersedia untuk memuat preset.', true);
    return;
  }

  const preset = getPresets()[name];
  if (!preset) return;

  // Backward-compatible with single-chart presets ({ code, options })
  const chartList =
    Array.isArray(preset.charts) && preset.charts.length > 0
      ? preset.charts
      : preset.options || preset.optionsBuilder
        ? [
            {
              target: DEFAULT_CHART_TARGET,
              code: preset.code || null,
              optionsBuilder: preset.optionsBuilder || null,
              options: preset.options || null
            }
          ]
        : [];

  if (chartList.length === 0) return;

  try {
    destroyDynamicCharts({ resetDom: true });

    for (const c of chartList) {
      let graphData = null;
      if (currentRawData.length > 0 && c.code) {
        try {
          graphData = new Function('rawData', c.code)(currentRawData);
          currentGraphData = graphData;
        } catch {
          // Keep graphData null if transform fails on current range
        }
      }

      let resolvedOptions = c.options;
      if (c.optionsBuilder) {
        try {
          const built = new Function('graphData', 'rawData', c.optionsBuilder)(graphData, currentRawData);
          if (built && typeof built === 'object') {
            resolvedOptions = built;
          }
        } catch {
          resolvedOptions = c.options;
        }
      }

      if (!resolvedOptions || typeof resolvedOptions !== 'object') {
        throw new Error(`Konfigurasi grafik "${c.target || DEFAULT_CHART_TARGET}" tidak valid.`);
      }

      const target = (c.target && String(c.target).trim()) || DEFAULT_CHART_TARGET;
      const id = getOrCreateChartContainer(target);
      const instance = window.Highcharts.chart(id, resolvedOptions);
      dynamicCharts[id] = {
        target,
        code: c.code || null,
        optionsBuilder: c.optionsBuilder || null,
        options: resolvedOptions,
        instance
      };
      if (c.code) {
        lastTransformCode = c.code;
      }
    }

    updatePresetButtons();
    renderLog();
    setAiStatus(`Preset "${name}" dimuat (${chartList.length} grafik).`);
  } catch (err) {
    setAiStatus(`Gagal memuat preset: ${err.message || err}`, true);
  }
}

async function handlePresetDelete() {
  const selectEl = rootContainer?.querySelector('#preset-select');
  const name = selectEl?.value;
  if (!name) return;

  const confirmed = await confirmPresetDelete(name);
  if (!confirmed || !isMounted) return;

  const presets = getPresets();
  delete presets[name];
  savePresets(presets);
  refreshPresetSelect();
  setAiStatus(`Preset "${name}" dihapus.`);
}

function renderSummaryKpis(rows) {
  let totalMasuk = 0;
  let totalKeluar = 0;
  let countKeluar = 0;

  for (const row of rows) {
    if (Boolean(row.harta)) continue;
    const amount = getRowAmount(row);
    if (row.jenis_transaksi === 'Pemasukan') {
      totalMasuk += amount;
    } else if (row.jenis_transaksi === 'Pengeluaran') {
      totalKeluar += amount;
      countKeluar += 1;
    }
  }

  const net = totalMasuk - totalKeluar;
  const masukEl = rootContainer?.querySelector('#analisis-total-masuk');
  const keluarEl = rootContainer?.querySelector('#analisis-total-keluar');
  const netEl = rootContainer?.querySelector('#analisis-net-cashflow');
  const countEl = rootContainer?.querySelector('#analisis-tx-count');

  if (masukEl) masukEl.textContent = formatIDR(totalMasuk);
  if (keluarEl) keluarEl.textContent = formatIDR(totalKeluar);
  if (netEl) {
    netEl.textContent = formatIDR(net);
    netEl.className = `fs-5 fw-bold ${net >= 0 ? 'text-success' : 'text-danger'}`;
  }
  if (countEl) countEl.textContent = /*css*/ `${countKeluar} pengeluaran / ${rows.length} total`;
}

function renderKelompokChart(spendingRows) {
  const el = rootContainer?.querySelector('#analisis-kelompok-chart');
  if (!el) return;

  if (!window.Highcharts) {
    el.innerHTML = '<div class="text-center text-muted py-4">Highcharts tidak tersedia.</div>';
    return;
  }

  const totals = new Map();
  for (const row of spendingRows) {
    const key = row.kelompok && String(row.kelompok).trim() ? String(row.kelompok).trim() : 'Lainnya';
    totals.set(key, (totals.get(key) || 0) + getRowAmount(row));
  }

  const data = Array.from(totals.entries())
    .map(([name, y]) => ({ name, y }))
    .filter((d) => d.y > 0)
    .sort((a, b) => b.y - a.y);

  if (data.length === 0) {
    el.innerHTML = '<div class="text-center text-muted py-5">Tidak ada data pengeluaran pada rentang ini.</div>';
    return;
  }

  kelompokChart = window.Highcharts.chart(el, {
    chart: {
      type: 'pie',
      backgroundColor: 'transparent',
      height: 320
    },
    title: { text: null },
    credits: { enabled: false },
    tooltip: {
      pointFormatter() {
        return /*html*/ `<span style="color:${this.color}">\u25CF</span> <b>${formatIDR(this.y)}</b> (${this.percentage.toFixed(1)}%)<br/>`;
      }
    },
    plotOptions: {
      pie: {
        innerSize: '52%',
        allowPointSelect: true,
        cursor: 'pointer',
        dataLabels: {
          enabled: true,
          format: '<b>{point.name}</b>: {point.percentage:.1f}%'
        }
      }
    },
    series: [
      {
        name: 'Pengeluaran',
        data
      }
    ]
  });
}

function renderRutinChart(cashRows) {
  const el = rootContainer?.querySelector('#analisis-rutin-chart');
  if (!el) return;

  if (!window.Highcharts) {
    el.innerHTML = '<div class="text-center text-muted py-4">Highcharts tidak tersedia.</div>';
    return;
  }

  let keluarRutin = 0;
  let keluarNonRutin = 0;
  let masukRutin = 0;
  let masukNonRutin = 0;

  for (const row of cashRows) {
    const amount = getRowAmount(row);
    const isRutin = Boolean(row.rutin);
    if (row.jenis_transaksi === 'Pengeluaran') {
      if (isRutin) keluarRutin += amount;
      else keluarNonRutin += amount;
    } else if (row.jenis_transaksi === 'Pemasukan') {
      if (isRutin) masukRutin += amount;
      else masukNonRutin += amount;
    }
  }

  if (keluarRutin + keluarNonRutin + masukRutin + masukNonRutin === 0) {
    el.innerHTML = '<div class="text-center text-muted py-5">Tidak ada data transaksi pada rentang ini.</div>';
    return;
  }

  rutinChart = window.Highcharts.chart(el, {
    chart: {
      type: 'column',
      backgroundColor: 'transparent',
      height: 320
    },
    title: { text: null },
    credits: { enabled: false },
    xAxis: {
      categories: ['Pengeluaran', 'Pemasukan']
    },
    yAxis: {
      min: 0,
      title: { text: 'Nominal (IDR)' },
      labels: {
        formatter() {
          return formatIDR(this.value);
        }
      }
    },
    tooltip: {
      shared: true,
      valuePrefix: 'Rp '
    },
    series: [
      {
        name: 'Rutin',
        data: [keluarRutin, masukRutin],
        color: '#04a5e5'
      },
      {
        name: 'Non-Rutin',
        data: [keluarNonRutin, masukNonRutin],
        color: '#fe640b'
      }
    ]
  });
}

function renderDailyTrendChart(cashRows) {
  const el = rootContainer?.querySelector('#analisis-trend-chart');
  if (!el) return;

  if (!window.Highcharts) {
    el.innerHTML = '<div class="text-center text-muted py-4">Highcharts tidak tersedia.</div>';
    return;
  }

  const byDate = new Map();
  for (const row of cashRows) {
    if (!row.tanggal) continue;
    if (row.jenis_transaksi !== 'Pemasukan' && row.jenis_transaksi !== 'Pengeluaran') continue;

    if (!byDate.has(row.tanggal)) {
      byDate.set(row.tanggal, { masuk: 0, keluar: 0 });
    }
    const entry = byDate.get(row.tanggal);
    const amount = getRowAmount(row);
    if (row.jenis_transaksi === 'Pemasukan') {
      entry.masuk += amount;
    } else {
      entry.keluar += amount;
    }
  }

  const sortedDates = Array.from(byDate.keys()).sort();
  if (sortedDates.length === 0) {
    el.innerHTML = '<div class="text-center text-muted py-5">Tidak ada tren harian pada rentang ini.</div>';
    return;
  }

  const masukData = sortedDates.map((d) => [Date.parse(`${d}T00:00:00Z`), byDate.get(d).masuk]);
  const keluarData = sortedDates.map((d) => [Date.parse(`${d}T00:00:00Z`), byDate.get(d).keluar]);

  dailyTrendChart = window.Highcharts.chart(el, {
    chart: {
      type: 'areaspline',
      backgroundColor: 'transparent',
      height: 300
    },
    title: { text: null },
    credits: { enabled: false },
    xAxis: {
      type: 'datetime',
      labels: { format: '{value:%d %b}' }
    },
    yAxis: {
      min: 0,
      title: { text: 'Nominal (IDR)' },
      labels: {
        formatter() {
          return formatIDR(this.value);
        }
      }
    },
    tooltip: {
      shared: true,
      xDateFormat: '%d %b %Y',
      valuePrefix: 'Rp '
    },
    plotOptions: {
      areaspline: {
        fillOpacity: 0.15
      }
    },
    series: [
      {
        name: 'Pengeluaran',
        data: keluarData,
        color: '#d20f39'
      },
      {
        name: 'Pemasukan',
        data: masukData,
        color: '#40a02b'
      }
    ]
  });
}

function renderTopItemsTable(spendingRows) {
  const tbody = rootContainer?.querySelector('#analisis-top-items-body');
  if (!tbody) return;

  const topItems = [...spendingRows]
    .map((row) => ({
      ...row,
      totalAmount: getRowAmount(row)
    }))
    .sort((a, b) => b.totalAmount - a.totalAmount)
    .slice(0, 10);

  if (topItems.length === 0) {
    tbody.innerHTML = /*html*/ `
      <tr>
        <td colspan="4" class="text-center text-muted py-4">Tidak ada pengeluaran pada rentang tanggal ini.</td>
      </tr>
    `;
    return;
  }

  tbody.innerHTML = topItems
    .map((item, idx) => {
      const rutinBadge = Boolean(item.rutin)
        ? '<span class="badge text-bg-info ms-1">Rutin</span>'
        : '<span class="badge bg-body-secondary text-body border ms-1">Non-Rutin</span>';
      const kelompok = item.kelompok && String(item.kelompok).trim() ? item.kelompok : 'Lainnya';

      return /*html*/ `
      <tr>
        <td class="text-muted fw-semibold">${idx + 1}</td>
        <td>
          <div class="fw-semibold">${escapeHtml(item.barang || '-')}</div>
          <div class="small text-muted">${escapeHtml(item.tanggal || '')}${rutinBadge}</div>
        </td>
        <td><span class="badge text-bg-secondary">${escapeHtml(kelompok)}</span></td>
        <td class="text-end fw-bold text-danger text-nowrap">${escapeHtml(formatIDR(item.totalAmount))}</td>
      </tr>
    `;
    })
    .join('');
}

async function refreshData() {
  if (!isMounted || !rootContainer) return;

  setAiStatus('Memuat data transaksi...');
  try {
    const [rows, compsRows] = await Promise.all([
      transaksiModel.getInRange(currentStartDate, currentEndDate),
      transaksiModel.compsGraph(currentStartDate, currentEndDate)
    ]);
    if (!isMounted) return;

    const safeRows = rows || [];
    currentRawData = safeRows.map(mapRawRow);
    currentGraphData = null;

    const cashRows = safeRows.filter((r) => !Boolean(r.harta));
    const spendingRows = cashRows.filter((r) => r.jenis_transaksi === 'Pengeluaran');

    destroyCharts();
    renderSummaryKpis(safeRows);
    renderKelompokChart(spendingRows);
    renderKelompokTreemap(compsRows);
    renderRutinChart(cashRows);
    renderDailyTrendChart(cashRows);
    renderTopItemsTable(spendingRows);

    const refreshed = refreshDynamicCharts();
    setAiStatus(
      refreshed > 0
        ? `Data siap: ${currentRawData.length} transaksi. ${refreshed} grafik dinamis diperbarui otomatis.`
        : `Data siap: ${currentRawData.length} transaksi. Minta AI (WebMCP) atau muat preset untuk grafik dinamis.`
    );
  } catch (err) {
    console.error('Failed loading analisis view:', err);
    setAiStatus(`Gagal memuat data: ${err.message || err}`, true);
    showAlert(`Gagal memuat analisis: ${err.message || err}`, 'danger');
  }
}

function parseYmdToDate(ymd) {
  const [y, m, d] = String(ymd || '')
    .split('-')
    .map(Number);
  if (!y || !m || !d) return new Date();
  return new Date(y, m - 1, d);
}

function initDatePicker() {
  const startInput = rootContainer?.querySelector('#analisis-start-date');
  const endInput = rootContainer?.querySelector('#analisis-end-date');
  if (!startInput || !endInput || !window.flatpickr) return;

  destroyDatePicker();
  if (presetSlimSelect) {
    try {
      presetSlimSelect.destroy();
    } catch {
      // Ignore destroy errors
    }
    presetSlimSelect = null;
  }
  const plugins = window.rangePlugin ? [new window.rangePlugin({ input: endInput })] : [];
  datePicker = window.flatpickr(startInput, {
    disableMobile: true,
    plugins,
    dateFormat: 'd M Y',
    defaultDate: [parseYmdToDate(currentStartDate), parseYmdToDate(currentEndDate)],
    onReady(_dates, _str, fp) {
      attachDateRangePresets(fp, (start, end) => {
        currentStartDate = formatDBDate(start);
        currentEndDate = formatDBDate(end);
        refreshData();
      });
    },
    onChange(selectedDates) {
      if (!selectedDates || selectedDates.length === 0) return;
      const start = selectedDates[0];
      const end = selectedDates[1] || start;
      currentStartDate = formatDBDate(start);
      currentEndDate = formatDBDate(end);
      if (selectedDates.length === 2 || plugins.length === 0) {
        setSessionDateRange(currentStartDate, currentEndDate);
        refreshData();
      }
    }
  });
}

function bindDynamicChartEvents(signal) {
  const toggleLogBtn = rootContainer?.querySelector('#btn-toggle-log');
  const logEl = rootContainer?.querySelector('#analisis-transform-log');
  const presetSelect = rootContainer?.querySelector('#preset-select');
  const presetLoadBtn = rootContainer?.querySelector('#preset-load');
  const presetSaveBtn = rootContainer?.querySelector('#preset-save');
  const presetDeleteBtn = rootContainer?.querySelector('#preset-delete');

  if (toggleLogBtn && logEl) {
    toggleLogBtn.addEventListener(
      'click',
      () => {
        const isHidden = logEl.classList.contains('d-none');
        logEl.classList.toggle('d-none', !isHidden);
        toggleLogBtn.textContent = isHidden ? 'Sembunyikan Log Transformasi' : 'Log Transformasi';
      },
      { signal }
    );
  }

  if (presetSelect) {
    presetSelect.addEventListener('change', () => updatePresetButtons(), { signal });
  }

  if (presetLoadBtn) {
    presetLoadBtn.addEventListener('click', () => handlePresetLoad(), { signal });
  }

  if (presetSaveBtn) {
    presetSaveBtn.addEventListener('click', () => handlePresetSave(), { signal });
  }

  if (presetDeleteBtn) {
    presetDeleteBtn.addEventListener('click', () => handlePresetDelete(), { signal });
  }
}

function createWebMCPAnalyticsTools() {
  const ensureMounted = () => {
    if (!isMounted || !rootContainer) {
      return {
        success: false,
        error: 'Halaman Analisis sedang tidak aktif. Buka halaman Analisis terlebih dahulu.'
      };
    }
    return null;
  };

  return [
    {
      name: 'get_raw_transactions',
      description:
        'Langkah 1: Mendapatkan baris data transaksi mentah sesuai rentang tanggal aktif di halaman Analisis. Kirim startDate & endDate (format YYYY-MM-DD) untuk mengubah periode dan memuat ulang data.',
      inputSchema: {
        type: 'object',
        properties: {
          startDate: {
            type: 'string',
            description: 'Format YYYY-MM-DD, opsional. Jika diisi bersama endDate, memperbarui periode aktif.'
          },
          endDate: {
            type: 'string',
            description: 'Format YYYY-MM-DD, opsional.'
          }
        }
      },
      execute: async (params = {}) => {
        const guardError = ensureMounted();
        if (guardError) return guardError;

        if (params && (params.startDate || params.endDate)) {
          if (!isValidYmdDate(params.startDate) || !isValidYmdDate(params.endDate)) {
            return {
              success: false,
              error: 'startDate dan endDate harus berformat YYYY-MM-DD yang valid.'
            };
          }
          currentStartDate = params.startDate.trim();
          currentEndDate = params.endDate.trim();
          if (datePicker && typeof datePicker.setDate === 'function') {
            try {
              datePicker.setDate([parseYmdToDate(currentStartDate), parseYmdToDate(currentEndDate)], false);
            } catch {
              // Ignore Flatpickr setDate errors
            }
          }
        }

        await refreshData();
        if (!isMounted) {
          return {
            success: false,
            error: 'Halaman Analisis ditutup saat memuat data.'
          };
        }

        return {
          success: true,
          startDate: currentStartDate,
          endDate: currentEndDate,
          count: currentRawData.length,
          data: currentRawData
        };
      }
    },
    {
      name: 'transform_data',
      description:
        'Langkah 2: Menjalankan kode JavaScript dengan parameter `rawData` untuk mentransformasi transaksi mentah menjadi data grafik. Wajib menggunakan `return`.',
      inputSchema: {
        type: 'object',
        properties: {
          code: {
            type: 'string',
            description: 'Body fungsi JS menerima `rawData` dan mengembalikan hasil transformasi.'
          }
        },
        required: ['code']
      },
      execute: async (params = {}) => {
        const guardError = ensureMounted();
        if (guardError) return guardError;

        if (!params || typeof params.code !== 'string' || !params.code.trim()) {
          return {
            success: false,
            error: 'Parameter "code" (string) wajib diisi.'
          };
        }

        try {
          const transformFn = new Function('rawData', params.code);
          const data = transformFn(currentRawData);
          currentGraphData = data;
          lastTransformCode = params.code;
          renderLog();
          setAiStatus('Transformasi data berhasil dijalankan oleh AI.');
          return {
            success: true,
            data
          };
        } catch (err) {
          setAiStatus(`Transformasi data gagal: ${err.message || err}`, true);
          return {
            success: false,
            error: err.message || String(err)
          };
        }
      }
    },
    {
      name: 'update_chart_config',
      description:
        'Langkah 3: Merender grafik Highcharts dinamis di halaman Analisis. Mendukung multi-grafik via parameter "target". Direkomendasikan mengirim "optionsBuilder" agar otomatis diperbarui saat periode tanggal berubah.',
      inputSchema: {
        type: 'object',
        properties: {
          target: {
            type: 'string',
            description: 'Nama target grafik (opsional, default: "chart").'
          },
          options: {
            type: 'object',
            description: 'Objek Highcharts.Options statis.'
          },
          optionsBuilder: {
            type: 'string',
            description: 'Body fungsi JS menerima `(graphData, rawData)` dan mengembalikan objek Highcharts.Options.'
          }
        }
      },
      execute: async (params = {}) => {
        const guardError = ensureMounted();
        if (guardError) return guardError;

        if (!window.Highcharts) {
          return {
            success: false,
            error: 'Highcharts tidak tersedia di halaman ini.'
          };
        }

        if (!params || (!params.options && !params.optionsBuilder)) {
          return {
            success: false,
            error: 'Wajib mengisi salah satu: "options" atau "optionsBuilder".'
          };
        }

        try {
          const target = (params.target && String(params.target).trim()) || DEFAULT_CHART_TARGET;
          const containerId = getOrCreateChartContainer(target);

          let resolvedOptions = params.options;
          if (params.optionsBuilder) {
            if (typeof params.optionsBuilder !== 'string') {
              return {
                success: false,
                error: 'Parameter "optionsBuilder" harus berupa string kode JS.'
              };
            }
            resolvedOptions = new Function('graphData', 'rawData', params.optionsBuilder)(
              currentGraphData,
              currentRawData
            );
          }

          if (!resolvedOptions || typeof resolvedOptions !== 'object') {
            return {
              success: false,
              error: 'Konfigurasi Highcharts harus berupa objek yang valid.'
            };
          }

          if (dynamicCharts[containerId]?.instance) {
            try {
              dynamicCharts[containerId].instance.destroy();
            } catch {
              // Ignore Highcharts destroy errors
            }
          }

          const instance = window.Highcharts.chart(containerId, resolvedOptions);
          dynamicCharts[containerId] = {
            target,
            code: lastTransformCode,
            optionsBuilder: params.optionsBuilder || null,
            options: resolvedOptions,
            instance
          };

          updatePresetButtons();
          renderLog();
          setAiStatus(`Grafik "${target}" berhasil dirender oleh AI.`);

          return {
            success: true,
            target,
            containerId,
            autoRefresh: Boolean(params.optionsBuilder && lastTransformCode),
            activeCharts: Object.values(dynamicCharts).map((c) => c.target)
          };
        } catch (err) {
          setAiStatus(`Render grafik gagal: ${err.message || err}`, true);
          return {
            success: false,
            error: err.message || String(err)
          };
        }
      }
    },
    {
      name: 'delete_chart',
      description:
        'Menghapus grafik dinamis dengan "target" tertentu, atau menghapus semua grafik dinamis jika "target" dikosongkan.',
      inputSchema: {
        type: 'object',
        properties: {
          target: {
            type: 'string',
            description: 'Nama target grafik yang dihapus. Kosongkan untuk menghapus semua grafik dinamis.'
          }
        }
      },
      execute: async (params = {}) => {
        const guardError = ensureMounted();
        if (guardError) return guardError;

        const rawTarget =
          params && params.target !== undefined && params.target !== null ? String(params.target).trim() : '';

        if (!rawTarget) {
          destroyDynamicCharts({ resetDom: true });
          updatePresetButtons();
          renderLog();
          setAiStatus('Semua grafik dinamis dihapus.');
          return {
            success: true,
            activeCharts: []
          };
        }

        const id = containerIdFor(rawTarget);
        if (!dynamicCharts[id]) {
          return {
            success: false,
            error: `Grafik dengan target "${rawTarget}" tidak ditemukan.`
          };
        }

        try {
          dynamicCharts[id].instance?.destroy();
        } catch {
          // Ignore Highcharts destroy errors
        }
        delete dynamicCharts[id];
        removeChartContainer(id);

        updatePresetButtons();
        renderLog();
        setAiStatus(`Grafik "${rawTarget}" dihapus.`);

        return {
          success: true,
          activeCharts: Object.values(dynamicCharts).map((c) => c.target)
        };
      }
    }
  ];
}

function registerWebMCPAnalytics() {
  const tools = createWebMCPAnalyticsTools();

  const mc =
    (typeof document !== 'undefined' && document.modelContext) ||
    (typeof navigator !== 'undefined' && navigator.modelContext) ||
    null;

  if (mc && typeof mc.registerTool === 'function') {
    for (const tool of tools) {
      try {
        Promise.resolve(mc.registerTool(tool)).catch((err) => {
          console.warn('WebMCP analytics tool registration rejected:', err);
        });
      } catch (err) {
        console.warn('WebMCP analytics tool registration failed:', err);
      }
    }
  }

  if (typeof window !== 'undefined' && window.webmcp && typeof window.webmcp.registerTool === 'function') {
    for (const tool of tools) {
      try {
        window.webmcp.registerTool(tool);
      } catch {
        // Ignore registration errors
      }
    }
  }
}

function unregisterWebMCPAnalytics() {
  const mc =
    (typeof document !== 'undefined' && document.modelContext) ||
    (typeof navigator !== 'undefined' && navigator.modelContext) ||
    null;

  if (mc && typeof mc.unregisterTool === 'function') {
    for (const name of WEBMCP_ANALISIS_TOOL_NAMES) {
      try {
        Promise.resolve(mc.unregisterTool(name)).catch(() => {});
      } catch {
        // Ignore unregister errors
      }
    }
  }

  if (typeof window !== 'undefined' && window.webmcp) {
    for (const name of WEBMCP_ANALISIS_TOOL_NAMES) {
      try {
        if (typeof window.webmcp.unregisterTool === 'function') {
          window.webmcp.unregisterTool(name);
        } else if (window.webmcp.tools instanceof Map) {
          window.webmcp.tools.delete(name);
        }
      } catch {
        // Ignore unregister errors
      }
    }
  }
}

function buildSkeletonHtml() {
  return /*html*/ `
    <div class="container py-3">
      <!-- Hero Summary & Date Range Selector -->
      <div class="card analisis-card rounded-4 overflow-hidden mb-3">
        <div class="card-body p-3 p-sm-4">
          <div class="d-flex flex-column flex-lg-row justify-content-between align-items-center gap-3 mb-3 text-center text-lg-start">
            <div>
              <h1 class="h5 fw-bold mb-1 analisis-title"><i class="fas fa-chart-line me-2" aria-hidden="true"></i>Analisis Keuangan</h1>
              <div id="analisis-tx-count" class="small text-muted">Memuat data...</div>
            </div>
            <div class="d-flex flex-wrap align-items-center justify-content-center justify-content-lg-end gap-2 mx-auto mx-lg-0">
              <div class="date-range input-group" style="width: min(100%, 340px);">
                <input class="form-control" id="analisis-start-date" type="text" placeholder="Mulai" readonly>
                <span class="input-group-text">s/d</span>
                <input class="form-control" id="analisis-end-date" type="text" placeholder="Akhir" readonly>
              </div>
              <button type="button" id="btn-download-csv" class="btn btn-sm analisis-btn-outline py-2 flex-shrink-0" title="Ekspor transaksi rentang tanggal aktif ke CSV">
                <i class="fas fa-file-csv me-1"></i>Ekspor CSV
              </button>
            </div>
          </div>
          <div class="row g-2">
            <div class="col-12 col-md-4">
              <div class="p-3 rounded-3 h-100 text-center" style="background: color-mix(in srgb, var(--bs-success) 10%, transparent); border: 1px solid color-mix(in srgb, var(--bs-success) 24%, transparent);">
                <div class="small text-muted fw-semibold mb-1">Total Pemasukan</div>
                <div id="analisis-total-masuk" class="fs-5 fw-bold text-success" style="font-variant-numeric: tabular-nums;">Rp 0</div>
              </div>
            </div>
            <div class="col-12 col-md-4">
              <div class="p-3 rounded-3 h-100 text-center" style="background: color-mix(in srgb, var(--bs-danger) 10%, transparent); border: 1px solid color-mix(in srgb, var(--bs-danger) 24%, transparent);">
                <div class="small text-muted fw-semibold mb-1">Total Pengeluaran</div>
                <div id="analisis-total-keluar" class="fs-5 fw-bold text-danger" style="font-variant-numeric: tabular-nums;">Rp 0</div>
              </div>
            </div>
            <div class="col-12 col-md-4">
              <div class="p-3 rounded-3 h-100 text-center" style="background: color-mix(in srgb, var(--primary-color) 10%, transparent); border: 1px solid color-mix(in srgb, var(--primary-color) 26%, transparent);">
                <div class="small text-muted fw-semibold mb-1">Selisih (Net Cashflow)</div>
                <div id="analisis-net-cashflow" class="fs-5 fw-bold text-primary" style="font-variant-numeric: tabular-nums;">Rp 0</div>
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- Row 1: Daily Trend (wide) + Rutin vs Non-Rutin (narrow) -->
      <div class="row g-3 mb-3">
        <div class="col-12 col-lg-8">
          <div class="card rounded-4 overflow-hidden h-100">
            <div class="card-header bg-transparent border-0 pt-3 px-3">
              <h2 class="h6 fw-bold mb-0"><i class="fas fa-wave-square me-2 text-info" aria-hidden="true"></i>Tren Harian Pemasukan & Pengeluaran</h2>
            </div>
            <div class="card-body">
              <div id="analisis-trend-chart" style="min-height: 300px;"></div>
            </div>
          </div>
        </div>
        <div class="col-12 col-lg-4">
          <div class="card rounded-4 overflow-hidden h-100">
            <div class="card-header bg-transparent border-0 pt-3 px-3">
              <h2 class="h6 fw-bold mb-0"><i class="fas fa-balance-scale me-2 text-warning" aria-hidden="true"></i>Rutin vs Non-Rutin</h2>
            </div>
            <div class="card-body">
              <div id="analisis-rutin-chart" style="min-height: 300px;"></div>
            </div>
          </div>
        </div>
      </div>

      <!-- Row 2: Category Breakdown + Top 10 Spending -->
      <div class="row g-3 mb-3">
        <div class="col-12 col-lg-5">
          <div class="card rounded-4 overflow-hidden h-100">
            <div class="card-header bg-transparent border-0 pt-3 px-3">
              <h2 class="h6 fw-bold mb-0"><i class="fas fa-chart-pie me-2 text-primary" aria-hidden="true"></i>Pengeluaran per Kelompok</h2>
            </div>
            <div class="card-body">
              <div id="analisis-kelompok-chart" style="min-height: 320px;"></div>
            </div>
          </div>
        </div>
        <div class="col-12 col-lg-7">
          <div class="card rounded-4 overflow-hidden h-100">
            <div class="card-header bg-transparent border-0 pt-3 px-3">
              <h2 class="h6 fw-bold mb-0"><i class="fas fa-fire me-2 text-danger" aria-hidden="true"></i>10 Pengeluaran Terbesar</h2>
            </div>
            <div class="card-body p-0">
              <div class="table-responsive">
                <table class="table table-hover align-middle mb-0">
                  <thead class="analisis-table-head">
                    <tr>
                      <th style="width: 48px;">#</th>
                      <th>Item / Barang</th>
                      <th>Kelompok</th>
                      <th class="text-end">Total</th>
                    </tr>
                  </thead>
                  <tbody id="analisis-top-items-body">
                    <tr>
                      <td colspan="4" class="text-center text-muted py-4">Memuat data...</td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- Row 2.5: Treemap Komposisi Pengeluaran Berdasarkan Kelompok -->
      <div class="card rounded-4 overflow-hidden mb-3">
        <div class="card-header bg-transparent border-0 pt-3 px-3">
          <h2 class="h6 fw-bold mb-0"><i class="fas fa-th-large me-2 text-danger" aria-hidden="true"></i>Komposisi Pengeluaran Berdasarkan Kelompok</h2>
        </div>
        <div class="card-body">
          <div id="analisis-treemap-chart" style="min-height: 340px;"></div>
        </div>
      </div>

      <!-- Row 3: AI / WebMCP Dynamic Charts & Local Presets -->
      <div class="card analisis-card rounded-4 overflow-hidden mb-4">
        <div class="card-header bg-transparent border-0 pt-3 px-3 d-flex justify-content-between align-items-center flex-wrap gap-2">
          <h2 class="h6 fw-bold mb-0"><i class="fas fa-robot me-2" style="color: var(--primary-color);" aria-hidden="true"></i>Grafik Dinamis AI (WebMCP) & Preset Lokal</h2>
          <button type="button" class="btn btn-sm analisis-btn-outline py-2" id="btn-toggle-log">Log Transformasi</button>
        </div>
        <div class="card-body">
          <div class="row g-2 align-items-center mb-3">
            <div class="col-12 col-md">
              <div class="d-flex gap-2 align-items-center">
                <div class="flex-grow-1 min-w-0">
                  <select id="preset-select">
                    <option value="">Preset tersimpan...</option>
                  </select>
                </div>
                <button type="button" class="btn btn-sm analisis-btn-outline text-nowrap py-2" id="preset-load" title="Muat preset" disabled>
                  <i class="fas fa-play me-1"></i>Muat
                </button>
              </div>
            </div>
            <div class="col-12 col-md-auto d-flex gap-2">
              <button type="button" class="btn btn-sm analisis-btn-primary py-2 flex-fill flex-md-grow-0" id="preset-save" title="Simpan grafik saat ini sebagai preset" disabled>
                <i class="fas fa-save me-1"></i>Simpan
              </button>
              <button type="button" class="btn btn-sm analisis-btn-danger py-2 flex-fill flex-md-grow-0" id="preset-delete" title="Hapus preset" disabled>
                <i class="fas fa-trash me-1"></i>Hapus
              </button>
            </div>
          </div>
          <div id="analisis-ai-status" class="analisis-status-bar small text-muted mb-2">Menunggu data transaksi...</div>
          <pre id="analisis-transform-log" class="small bg-body-tertiary p-2 rounded d-none mb-3" style="white-space: pre-wrap;">Belum ada transformasi yang dijalankan.</pre>
          <div id="charts-container">
            <div id="chart"></div>
          </div>
        </div>
      </div>
    </div>
  `;
}

export async function mount(container, _params) {
  isMounted = true;
  rootContainer = container;
  if (!document.getElementById(STYLE_ID)) {
    const styleEl = document.createElement('style');
    styleEl.id = STYLE_ID;
    styleEl.textContent = ANALISIS_CSS;
    document.head.appendChild(styleEl);
  }
  currentRawData = [];
  currentGraphData = null;
  lastTransformCode = null;
  dynamicCharts = {};

  if (viewAbortController) {
    viewAbortController.abort();
  }
  viewAbortController = new AbortController();
  const { signal } = viewAbortController;

  const range = getDefaultMonthRange();
  const savedRange = getSessionDateRange(range.start, range.end);
  currentStartDate = savedRange.start;
  currentEndDate = savedRange.end;

  container.innerHTML = buildSkeletonHtml();
  initDatePicker();
  bindDynamicChartEvents(signal);

  const [, ,] = await Promise.all([ensureSlimSelect().catch(() => false), loadPresets(), refreshData()]);
  if (!isMounted || signal.aborted) return;
  const presetSelectEl = container.querySelector('#preset-select');
  if (presetSelectEl && window.SlimSelect) {
    presetSlimSelect = new window.SlimSelect({
      select: presetSelectEl,
      settings: {
        placeholderText: 'Preset tersimpan...',
        searchPlaceholder: 'Cari preset...',
        allowDeselect: true
      }
    });
  }

  const csvBtn = container.querySelector('#btn-download-csv');
  csvBtn?.addEventListener(
    'click',
    async () => {
      if (!currentStartDate || !currentEndDate) {
        showAlert('Silakan pilih rentang tanggal terlebih dahulu.', 'warning');
        return;
      }
      csvBtn.disabled = true;
      try {
        const rows = await transaksiModel.getInRange(currentStartDate, currentEndDate);
        if (!isMounted || signal.aborted) return;
        const lines = ['sep=,', CSV_COLS.map(quoteCSV).join(',')];
        for (const r of rows || []) lines.push(CSV_COLS.map((c) => quoteCSV(r[c])).join(','));
        downloadCsvBlob(
          new Blob([`\uFEFF${lines.join('\r\n')}`], { type: 'text/csv;charset=utf-8;' }),
          `aruslog_export_${formatCsvStamp()}.csv`
        );
        showAlert(`Berhasil mengekspor ${rows?.length || 0} transaksi ke CSV.`, 'success');
      } catch (err) {
        showAlert(`Gagal mengekspor CSV: ${err?.message || err}`, 'danger');
      } finally {
        if (isMounted) csvBtn.disabled = false;
      }
    },
    { signal }
  );
  refreshPresetSelect();
  renderLog();
  registerWebMCPAnalytics();

  window.addEventListener(
    'aruslog:db-updated',
    async () => {
      await loadPresets();
      if (!isMounted || signal.aborted) return;
      const selectEl = rootContainer?.querySelector('#preset-select');
      refreshPresetSelect(selectEl?.value || '');
      refreshData();
    },
    { signal }
  );
}

export function unmount() {
  isMounted = false;
  if (viewAbortController) {
    viewAbortController.abort();
    viewAbortController = null;
  }
  unregisterWebMCPAnalytics();
  destroyCharts();
  destroyDynamicCharts();
  destroyDatePicker();
  if (presetSlimSelect) {
    try {
      presetSlimSelect.destroy();
    } catch {
      // Ignore destroy errors
    }
    presetSlimSelect = null;
  }
  currentRawData = [];
  currentGraphData = null;
  lastTransformCode = null;
  rootContainer = null;
}
