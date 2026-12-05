const HTML_ESCAPE_MAP = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;'
};

/**
 * Escape HTML special characters for safe DOM insertion.
 * @param {*} str
 * @returns {string}
 */
/**
 * Short display form of a record ID: legacy IDs padded to 4 digits (#0042), long
 * cross-device IDs as their last 6 digits (#…045217). Show the full ID where exactness matters.
 * @param {string|number} id
 */
export function formatRecordId(id) {
  const s = String(id ?? '');
  return s.length > 6 ? `…${s.slice(-6)}` : s.padStart(4, '0');
}

export function escapeHtml(str) {
  if (str === null || str === undefined) return '';
  return String(str).replace(/[&<>"']/g, (ch) => HTML_ESCAPE_MAP[ch]);
}

/**
 * Format a numeric amount as Indonesian Rupiah (e.g. "Rp 1.500.000").
 * @param {number|string} num
 * @returns {string}
 */
export function formatIDR(num) {
  const parsed = Number(num || 0);
  const safeNum = Number.isFinite(parsed) ? parsed : 0;
  return 'Rp ' + safeNum.toLocaleString('id-ID');
}

/**
 * Format a numeric string/value using Indonesian thousands/decimal separators (1.250,50).
 * @param {number|string} val
 * @returns {string}
 */
export function formatID(val) {
  if (val === null || val === undefined || val === '') return '';
  const parts = String(val)
    .replace(/[^0-9,]/g, '')
    .split(',');
  parts[0] = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return parts.length > 1 ? `${parts[0]},${parts[1].substring(0, 4)}` : parts[0];
}

/**
 * Convert an Indonesian-formatted number string (e.g. "1.250,50") to a JS float.
 * @param {number|string} str
 * @returns {number}
 */
export function parseIDNumber(str) {
  if (typeof str === 'number') return Number.isFinite(str) ? str : 0;
  if (!str) return 0;
  const raw = String(str).trim().replace(/\./g, '').replace(',', '.');
  const num = parseFloat(raw);
  return Number.isFinite(num) ? num : 0;
}

function normalizeDateInput(date) {
  if (date instanceof Date) return Number.isNaN(date.getTime()) ? null : date;
  if (typeof date === 'string' || typeof date === 'number') {
    const parsed = new Date(date);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  return null;
}

/**
 * Format a Date into YYYY-MM-DD (database format).
 * @param {Date|string|number} date
 * @returns {string}
 */
export function formatDBDate(date) {
  const d = normalizeDateInput(date);
  if (!d) return '';
  return new Intl.DateTimeFormat('en-CA', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(d);
}

/**
 * Format a Date in Indonesian locale with weekday and numeric date.
 * @param {Date|string|number} date
 * @returns {string}
 */
export function toDateShortMonth(date) {
  const d = normalizeDateInput(date);
  if (!d) return '';
  return new Intl.DateTimeFormat('id', {
    weekday: 'long',
    day: 'numeric',
    month: 'numeric',
    year: 'numeric'
  }).format(d);
}

/**
 * Format a Date to day-of-month numeric string in Indonesian locale.
 * @param {Date|string|number} date
 * @returns {string}
 */
export function toDate(date) {
  const d = normalizeDateInput(date);
  if (!d) return '';
  return new Intl.DateTimeFormat('id', {
    day: 'numeric'
  }).format(d);
}

/**
 * Display a Bootstrap toast notification using #toast-template into #toast-container.
 * Safely escapes title and message unless options.isHtml is true.
 * @param {string} message
 * @param {string} [type='primary']
 * @param {string|null} [title=null]
 * @param {{ isHtml?: boolean }} [options={}]
 */
export function showAlert(message, type = 'primary', title = null, options = {}) {
  const defaultTitles = {
    warning: 'Perhatian !',
    success: 'Berhasil',
    danger: 'Peringatan !!'
  };

  const template = document.querySelector('#toast-template');
  const container = document.querySelector('#toast-container');
  if (!template || !container) return;

  const toast = template.cloneNode(true);
  toast.id = '';
  toast.classList.remove('hide');
  toast.classList.add(`border-${type}`);

  const headerEl = toast.querySelector('.toast-header');
  if (headerEl) headerEl.classList.add(`bg-${type}`);

  const titleText = title ?? defaultTitles[type] ?? 'Pemberitahuan';
  const strongEl = toast.querySelector('strong');
  if (strongEl) {
    if (options?.isHtml) {
      strongEl.innerHTML = titleText;
    } else {
      strongEl.textContent = String(titleText);
    }
  }

  const bodyEl = toast.querySelector('.toast-body');
  if (bodyEl) {
    if (options?.isHtml) {
      bodyEl.innerHTML = message ?? '';
    } else {
      bodyEl.textContent = String(message ?? '');
    }
  }

  container.prepend(toast);

  if (window.bootstrap?.Toast) {
    const bsToast = window.bootstrap.Toast.getOrCreateInstance(toast);
    toast.addEventListener('hidden.bs.toast', () => toast.remove(), { once: true });
    bsToast.show();
  }
}

/**
 * Toggle the full-page loading overlay.
 * @param {boolean} visible
 */
export function setLoading(visible) {
  const el = document.querySelector('.loading-Page');
  if (!el) return;
  el.style.display = '';
  el.classList.toggle('is-hidden', !visible);
}

/**
 * Parse a single CSV line respecting quoted fields and escaped double quotes.
 * @param {string} line
 * @param {string} [delimiter=',']
 * @returns {string[]}
 */
export function parseCSVLine(line, delimiter = ',') {
  if (typeof line !== 'string') return [];
  const result = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (inQuotes) {
      if (char === '"') {
        if (i + 1 < line.length && line[i + 1] === '"') {
          current += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        current += char;
      }
    } else if (char === '"') {
      inQuotes = true;
    } else if (char === delimiter) {
      result.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  result.push(current);
  return result;
}

function isValidCalendarDate(year, month, day) {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

/**
 * Parse a date string from various spreadsheet locales into YYYY-MM-DD,
 * or return null if unrecognized/invalid.
 * @param {string} value
 * @returns {string|null}
 */
export function parseFlexibleDate(value) {
  if (value === null || value === undefined) return null;
  const trimmed = String(value).trim();
  if (trimmed === '') return null;

  const isoMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (isoMatch) {
    const year = parseInt(isoMatch[1], 10);
    const month = parseInt(isoMatch[2], 10);
    const day = parseInt(isoMatch[3], 10);
    return isValidCalendarDate(year, month, day) ? trimmed : null;
  }

  const flexMatch = /^(\d{1,4})[\/\-](\d{1,2})[\/\-](\d{1,4})$/.exec(trimmed);
  if (flexMatch) {
    const [, rawA, rawB, rawC] = flexMatch;
    let year;
    let month;
    let day;

    if (rawA.length === 4) {
      year = parseInt(rawA, 10);
      month = parseInt(rawB, 10);
      day = parseInt(rawC, 10);
    } else {
      const a = parseInt(rawA, 10);
      const b = parseInt(rawB, 10);
      year = parseInt(rawC, 10);
      if (a > 12) {
        day = a;
        month = b;
      } else if (b > 12) {
        month = a;
        day = b;
      } else {
        day = a;
        month = b;
      }
    }

    if (!isValidCalendarDate(year, month, day)) return null;
    const yyyy = String(year).padStart(4, '0');
    const mm = String(month).padStart(2, '0');
    const dd = String(day).padStart(2, '0');
    return `${yyyy}-${mm}-${dd}`;
  }

  return null;
}

let pdfJsPromise = null;
let slimSelectPromise = null;
let dashboardAssetsPromise = null;

function loadExternalScript(src) {
  return new Promise((resolve, reject) => {
    const existing = document.querySelector(`script[src="${src}"]`);
    if (existing) {
      if (existing.dataset.loaded === '1') {
        resolve();
        return;
      }
      existing.addEventListener('load', () => resolve(), { once: true });
      existing.addEventListener('error', () => reject(new Error(`Failed to load ${src}`)), { once: true });
      return;
    }
    const script = document.createElement('script');
    script.src = src;
    script.crossOrigin = 'anonymous';
    script.async = true;
    script.addEventListener(
      'load',
      () => {
        script.dataset.loaded = '1';
        resolve();
      },
      { once: true }
    );
    script.addEventListener('error', () => reject(new Error(`Failed to load ${src}`)), { once: true });
    document.head.appendChild(script);
  });
}

function loadExternalStylesheet(href) {
  if (document.querySelector(`link[href="${href}"]`)) return;
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = href;
  link.crossOrigin = 'anonymous';
  document.head.appendChild(link);
}

/**
 * Lazy-load PDF.js on demand when rendering PDF previews.
 */
export async function ensurePdfJs() {
  if (window.pdfjsLib) {
    if (window.pdfjsLib.GlobalWorkerOptions && !window.pdfjsLib.GlobalWorkerOptions.workerSrc) {
      window.pdfjsLib.GlobalWorkerOptions.workerSrc =
        'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.4.120/pdf.worker.min.js';
    }
    return window.pdfjsLib;
  }
  if (!pdfJsPromise) {
    pdfJsPromise = loadExternalScript('https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.4.120/pdf.min.js')
      .then(() => {
        if (window.pdfjsLib?.GlobalWorkerOptions) {
          window.pdfjsLib.GlobalWorkerOptions.workerSrc =
            'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.4.120/pdf.worker.min.js';
        }
        return window.pdfjsLib || null;
      })
      .catch((err) => {
        pdfJsPromise = null;
        throw err;
      });
  }
  return pdfJsPromise;
}

/**
 * Lazy-load SlimSelect CSS & JS on demand when mounting the Record view.
 */
export async function ensureSlimSelect() {
  if (window.SlimSelect) return window.SlimSelect;
  if (!slimSelectPromise) {
    loadExternalStylesheet('https://unpkg.com/slim-select@3/dist/slimselect.css');
    slimSelectPromise = loadExternalScript('https://unpkg.com/slim-select@3/dist/slimselect.js')
      .then(() => window.SlimSelect || null)
      .catch((err) => {
        slimSelectPromise = null;
        throw err;
      });
  }
  return slimSelectPromise;
}

/**
 * Lazy-load heavy dashboard libraries (Flatpickr, DataTables, Highcharts)
 * after storage onboarding is complete or when entering an app view.
 */
export async function ensureDashboardAssets() {
  if (window.flatpickr && window.Highcharts && window.jQuery?.fn?.DataTable) {
    return true;
  }
  if (!dashboardAssetsPromise) {
    loadExternalStylesheet('https://cdn.jsdelivr.net/npm/flatpickr/dist/flatpickr.min.css');
    loadExternalStylesheet('https://cdn.datatables.net/v/dt/jq-3.7.0/dt-2.3.1/r-3.0.4/datatables.min.css');
    loadExternalStylesheet('https://cdn.datatables.net/select/3.0.1/css/select.dataTables.css');

    const flatpickrTask = loadExternalScript('https://cdn.jsdelivr.net/npm/flatpickr')
      .then(() => loadExternalScript('https://cdn.jsdelivr.net/npm/flatpickr/dist/plugins/rangePlugin.js'))
      .then(() => {
        if (window.flatpickr?.localize) {
          window.flatpickr.localize({
            weekdays: {
              shorthand: ['Min', 'Sen', 'Sel', 'Rab', 'Kam', 'Jum', 'Sab'],
              longhand: ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu']
            },
            months: {
              shorthand: ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'],
              longhand: [
                'Januari',
                'Februari',
                'Maret',
                'April',
                'Mei',
                'Juni',
                'Juli',
                'Agustus',
                'September',
                'Oktober',
                'November',
                'Desember'
              ]
            },
            firstDayOfWeek: 1,
            rangeSeparator: ' s/d '
          });
        }
      });

    const dataTablesTask = loadExternalScript(
      'https://cdn.datatables.net/v/dt/jq-3.7.0/dt-2.3.1/r-3.0.4/datatables.min.js'
    ).then(() => loadExternalScript('https://cdn.datatables.net/select/3.0.1/js/dataTables.select.js'));

    const highchartsTask = loadExternalScript('https://cdn.jsdelivr.net/npm/highcharts@11/highcharts.js').then(() =>
      Promise.all([
        loadExternalScript('https://cdn.jsdelivr.net/npm/highcharts@11/modules/treemap.js'),
        loadExternalScript('https://cdn.jsdelivr.net/npm/highcharts@11/modules/sankey.js'),
        loadExternalScript('https://cdn.jsdelivr.net/npm/highcharts@11/modules/series-label.js'),
        loadExternalScript('https://cdn.jsdelivr.net/npm/highcharts@11/modules/exporting.js'),
        loadExternalScript('https://cdn.jsdelivr.net/npm/highcharts@11/modules/accessibility.js')
      ])
    );

    dashboardAssetsPromise = Promise.all([flatpickrTask, dataTablesTask, highchartsTask])
      .then(() => true)
      .catch((err) => {
        dashboardAssetsPromise = null;
        throw err;
      });
  }
  return dashboardAssetsPromise;
}

const SESSION_DATE_RANGE_KEY = 'aruslog_date_range';
const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Read the tab-scoped date range from sessionStorage, falling back to the given defaults.
 * @param {string} fallbackStart YYYY-MM-DD
 * @param {string} fallbackEnd YYYY-MM-DD
 * @returns {{ start: string, end: string }}
 */
export function getSessionDateRange(fallbackStart, fallbackEnd) {
  try {
    const raw = sessionStorage.getItem(SESSION_DATE_RANGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (YMD_RE.test(parsed?.start) && YMD_RE.test(parsed?.end)) {
        return { start: parsed.start, end: parsed.end };
      }
    }
  } catch {
    // Ignore sessionStorage errors
  }
  return { start: fallbackStart, end: fallbackEnd };
}

/**
 * Persist the active date range in sessionStorage (scoped to the current browser tab).
 * @param {string} start YYYY-MM-DD
 * @param {string} end YYYY-MM-DD
 */
export function setSessionDateRange(start, end) {
  if (!YMD_RE.test(start) || !YMD_RE.test(end)) return;
  try {
    sessionStorage.setItem(SESSION_DATE_RANGE_KEY, JSON.stringify({ start, end }));
  } catch {
    // Ignore sessionStorage errors
  }
}

/**
 * Append compact quick-preset chips inside a Flatpickr range calendar popup.
 * Keeps the page layout uncluttered on mobile while offering one-tap presets.
 * @param {object} fp Flatpickr instance
 * @param {(startDate: Date, endDate: Date) => void} [onApply]
 */
export function attachDateRangePresets(fp, onApply) {
  const container = fp?.calendarContainer;
  if (!container || container.querySelector('.fp-preset-bar')) return;

  const syncRangeInputs = (start, end) => {
    const inputs = fp.input?.closest('.date-range')?.querySelectorAll('input');
    if (inputs && inputs.length >= 2 && start && end) {
      const fmt = fp.config.dateFormat || 'd M Y';
      inputs[0].value = fp.formatDate(start, fmt);
      inputs[1].value = fp.formatDate(end, fmt);
      return true;
    }
    return false;
  };

  if (fp.selectedDates?.length >= 2) {
    syncRangeInputs(fp.selectedDates[0], fp.selectedDates[1]);
    setTimeout(() => {
      if (fp.selectedDates?.length >= 2) {
        syncRangeInputs(fp.selectedDates[0], fp.selectedDates[1]);
      }
    }, 0);
  }

  const bar = document.createElement('div');
  bar.className = 'fp-preset-bar';

  const makeRange = (key) => {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    if (key === '7d') {
      const start = new Date(today);
      start.setDate(start.getDate() - 6);
      return [start, today];
    }
    if (key === '30d') {
      const start = new Date(today);
      start.setDate(start.getDate() - 29);
      return [start, today];
    }
    if (key === 'this_month') {
      return [new Date(today.getFullYear(), today.getMonth(), 1), today];
    }
    if (key === 'last_month') {
      return [
        new Date(today.getFullYear(), today.getMonth() - 1, 1),
        new Date(today.getFullYear(), today.getMonth(), 0)
      ];
    }
    return [new Date(today.getFullYear(), 0, 1), today];
  };

  const presets = [
    { key: '7d', label: '7 Hari' },
    { key: '30d', label: '30 Hari' },
    { key: 'this_month', label: 'Bulan Ini' },
    { key: 'last_month', label: 'Bulan Lalu' },
    { key: 'this_year', label: 'Tahun Ini' }
  ];

  presets.forEach(({ key, label }) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'fp-preset-chip';
    btn.textContent = label;
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const [start, end] = makeRange(key);
      fp.setDate([start, end], true);
      if (
        !syncRangeInputs(start, end) &&
        typeof onApply === 'function' &&
        (!fp.config.onChange || fp.config.onChange.length === 0)
      ) {
        onApply(start, end);
      }
      fp.close();
    });
    bar.appendChild(btn);
  });

  container.appendChild(bar);
}
