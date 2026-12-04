export const APP_VERSION = '2.0.0-alpha.0';

export const DATATABLE_PAGE_LENGTH = 10;
export const DATATABLE_LENGTH_MENU = [10, 25, 50, 100];

export const APP_CONFIG = {
  name: 'ArusLog',
  repo: 'https://github.com/Kha-dr/ArusLog',
  repoSlug: 'Kha-dr/ArusLog',
  appUrl: 'https://arl.khadr.dev',
  datatable: {
    pageLength: DATATABLE_PAGE_LENGTH,
    lengthMenu: DATATABLE_LENGTH_MENU
  }
};

if (typeof window !== 'undefined') {
  window.ARUSLOG_CONFIG = APP_CONFIG;
}

export const JENIS_TRANSAKSI = ['Pengeluaran', 'Pemasukan', 'Pindah Buku'];

export const JENIS_UANG = ['Uang Hijau', 'Uang Biru', 'Uang Merah'];

export const GOOGLE_DRIVE_SCOPE =
  'https://www.googleapis.com/auth/drive.appdata https://www.googleapis.com/auth/userinfo.profile https://www.googleapis.com/auth/userinfo.email';

export const DEFAULT_GOOGLE_CLIENT_ID =
  '717721539852-1tb1neckm8al982i7hr6tf5jr17rh72d.apps.googleusercontent.com';
export const DEFAULT_AUTH_RELAY_URL = 'https://arl.khadr.dev';

const GOOGLE_CLIENT_ID_STORAGE_KEY = 'aruslog_google_client_id';
const AUTH_RELAY_URL_STORAGE_KEY = 'aruslog_auth_relay_url';

/**
 * Retrieve the configured Google OAuth Client ID from localStorage,
 * falling back to DEFAULT_GOOGLE_CLIENT_ID.
 * @returns {string}
 */
export function getGoogleClientId() {
  try {
    return localStorage.getItem(GOOGLE_CLIENT_ID_STORAGE_KEY) || DEFAULT_GOOGLE_CLIENT_ID;
  } catch {
    return DEFAULT_GOOGLE_CLIENT_ID;
  }
}

/**
 * Persist or clear the Google OAuth Client ID in localStorage.
 * @param {string} id
 */
export function setGoogleClientId(id) {
  try {
    const trimmed = typeof id === 'string' ? id.trim() : '';
    if (trimmed) {
      localStorage.setItem(GOOGLE_CLIENT_ID_STORAGE_KEY, trimmed);
    } else {
      localStorage.removeItem(GOOGLE_CLIENT_ID_STORAGE_KEY);
    }
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}

export function getAuthRelayUrl() {
  try {
    return (localStorage.getItem(AUTH_RELAY_URL_STORAGE_KEY) || DEFAULT_AUTH_RELAY_URL).replace(/\/+$/, '');
  } catch {
    return DEFAULT_AUTH_RELAY_URL.replace(/\/+$/, '');
  }
}

export function setAuthRelayUrl(url) {
  try {
    const trimmed = typeof url === 'string' ? url.trim().replace(/\/+$/, '') : '';
    if (trimmed) {
      localStorage.setItem(AUTH_RELAY_URL_STORAGE_KEY, trimmed);
    } else {
      localStorage.removeItem(AUTH_RELAY_URL_STORAGE_KEY);
    }
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}
