import { db } from './db/client.js';
import { enableLocalFileAutoSave, getConnectedLocalFile } from './db/local-file.js';
import * as rekeningModel from './models/rekening.js';
import * as gdrive from './sync/gdrive.js';
import { signInGoogleWithProtection } from './sync/guard.js';
import { registerWebMCP } from './components/webmcp.js';
import { initVoice } from './components/voice.js';
import { renderRouteSkeleton } from './components/skeleton.js';
import {
  clearSheetDismissedInSession,
  closeSheet,
  initNavSheet,
  isSheetDismissedInSession,
  refreshStorageConfigured
} from './components/nav-sheet.js';
import { ensureDashboardAssets, setLoading, showAlert } from './utils.js';
import { getAuthRelayUrl } from './config.js';
import { initPullToRefresh } from './components/pull-refresh.js';

window.showAlert = showAlert;

const earlyDbInit = db.init().catch((err) => err);

const DEFAULT_ROUTE = '/transactions';
const SESSION_ROUTE_KEY = 'aruslog_last_route';

const ROUTES = {
  '/onboarding': {
    title: 'Selamat Datang',
    load: () => import('./views/onboarding.js')
  },
  '/transactions': {
    title: 'Dashboard Transaksi',
    load: () => import('./views/transactions.js')
  },
  '/record': {
    title: 'Catat Transaksi',
    load: () => import('./views/record.js')
  },
  '/rekening': {
    title: 'Rekening',
    load: () => import('./views/rekening.js')
  },
  '/wishlist': {
    title: 'Wishlist',
    load: () => import('./views/wishlist.js')
  },
  '/analisis': {
    title: 'Analisis',
    load: () => import('./views/analisis.js')
  },
  '/setting': {
    title: 'Pengaturan',
    load: () => import('./views/setting.js')
  },
  '/attachment': {
    title: 'Unggah Lampiran',
    load: () => import('./views/attachment.js')
  }
};

let activeView = null;
let currentRoutePath = DEFAULT_ROUTE;
let routeRenderToken = 0;
let deferredInstallPrompt = null;

/**
 * Parse window.location.hash into { path, params }.
 * @returns {{ path: string, params: URLSearchParams }}
 */
function parseHash() {
  const rawHash = window.location.hash || '';
  const cleaned = rawHash.startsWith('#') ? rawHash.slice(1) : rawHash;
  const [rawPath, rawQuery] = cleaned.split('?');
  const normalizedPath =
    rawPath && rawPath.startsWith('/') ? rawPath.toLowerCase() : `/${(rawPath || '').toLowerCase()}`;
  const path = ROUTES[normalizedPath] ? normalizedPath : DEFAULT_ROUTE;
  const params = new URLSearchParams(rawQuery || '');
  return { path, params };
}

/**
 * Collapse the bottom navbar drawer if currently open.
 */
function collapseNavbarMenu() {
  const menuEl = document.getElementById('navbarSupportedContent');
  if (!menuEl || !menuEl.classList.contains('show')) return;
  if (window.bootstrap?.Collapse) {
    const instance = window.bootstrap.Collapse.getOrCreateInstance(menuEl, { toggle: false });
    instance.hide();
  } else {
    menuEl.classList.remove('show');
  }
}

/**
 * Sync the #btn-google-auth label & avatar/icon at the top of the Menu drawer.
 */
async function syncGoogleAuthButton() {
  syncDriveReconnectPill();

  const btn = document.getElementById('btn-google-auth');
  if (!btn) return;

  const signedIn = gdrive.isSignedIn();
  if (signedIn) {
    const profile = gdrive.getUserProfile();
    const displayName = profile?.name || profile?.email || 'Google Drive';
    const nodes = [];
    if (profile?.picture) {
      const img = document.createElement('img');
      img.src = profile.picture;
      img.alt = displayName;
      img.referrerPolicy = 'no-referrer';
      img.style.cssText = 'width: 28px; height: 28px; border-radius: 50%; object-fit: cover; flex-shrink: 0;';
      nodes.push(img);
    } else {
      const icon = document.createElement('i');
      icon.className = 'fab fa-google-drive flex-shrink-0';
      nodes.push(icon);
    }
    const textWrap = document.createElement('span');
    textWrap.className = 'text-truncate flex-grow-1';
    textWrap.style.minWidth = '0';
    textWrap.textContent = displayName;
    textWrap.title = displayName;
    const signoutHint = document.createElement('small');
    signoutHint.className = 'ms-auto opacity-75 flex-shrink-0';
    signoutHint.textContent = 'Keluar';
    nodes.push(textWrap, signoutHint);
    btn.replaceChildren(...nodes);
    btn.setAttribute('aria-label', `Keluar dari ${displayName}`);
    return;
  }

  const localFile = await getConnectedLocalFile();
  if (localFile?.name) {
    const icon = document.createElement('i');
    icon.className = 'fas fa-database flex-shrink-0';
    const localLabel = document.createElement('span');
    localLabel.className = 'flex-shrink-0';
    localLabel.textContent = 'Lokal';
    const fileBadge = document.createElement('small');
    fileBadge.className = 'ms-auto opacity-75 text-truncate';
    fileBadge.style.minWidth = '0';
    fileBadge.style.maxWidth = '150px';
    fileBadge.textContent = localFile.name;
    fileBadge.title = localFile.name;
    btn.replaceChildren(icon, localLabel, fileBadge);
    btn.setAttribute('aria-label', `Lokal (${localFile.name}) — klik untuk masuk Google Drive`);
    return;
  }

  const icon = document.createElement('i');
  icon.className = 'fab fa-google';
  const label = document.createElement('span');
  label.textContent = 'Masuk dengan Google';
  btn.replaceChildren(icon, label);
  btn.setAttribute('aria-label', 'Masuk dengan Google');
}

/**
 * Update the Drive sync status pill in the header.
 * @param {string} text
 * @param {string} [variant='secondary'] Bootstrap color variant (secondary, success, warning, danger, info)
 */
export function setDriveStatus(text, variant = 'secondary') {
  renderSyncStatus(text === 'Syncing...');
  syncGoogleAuthButton();
}

/**
 * One plain line under the logo: does this phone match Drive? Hidden when Drive isn't used.
 * @param {boolean} [syncing]
 */
function renderSyncStatus(syncing = false) {
  const el = document.getElementById('drive-status-pill');
  if (!el) return;
  if (!gdrive.getUserProfile()) {
    el.hidden = true;
    return;
  }
  const { pendingDeltas, pendingAttachments, dirty } = gdrive.getSyncState();
  const unsynced = (pendingDeltas || (dirty ? 1 : 0)) + pendingAttachments;
  el.hidden = false;
  el.textContent = syncing ? 'Menyinkronkan…' : unsynced > 0 ? `${unsynced} belum tersinkron` : 'Tersinkron ✓';
}

/**
 * Navigate programmatically to a hash route (e.g. '/record' or '/wishlist?action=add').
 * @param {string} route
 */
export function navigate(route) {
  const target = route.startsWith('#') ? route : `#${route.startsWith('/') ? route : '/' + route}`;
  if (window.location.hash === target) {
    renderCurrentRoute();
  } else {
    window.location.hash = target;
  }
}

/**
 * Get the currently active route path.
 * @returns {string}
 */
export function getCurrentRoute() {
  return currentRoutePath;
}

async function renderCurrentRoute(isInitial = false) {
  const container = document.getElementById('app-view');
  if (!container) return;

  collapseNavbarMenu();
  const parsedHash = parseHash();
  const configured = await refreshStorageConfigured();
  const allowSetting = parsedHash.path === '/setting' && sessionStorage.getItem('aruslog_allow_setting') === '1';
  const isStandalone = parsedHash.path === '/attachment';
  document.body.classList.toggle('standalone-view', isStandalone);
  if (!configured && parsedHash.path !== '/onboarding' && !isStandalone && !allowSetting) {
    clearSheetDismissedInSession(false);
    if (window.location.hash !== '#/onboarding') {
      window.location.replace('#/onboarding');
      return;
    }
  }
  if (parsedHash.path === '/onboarding') {
    clearSheetDismissedInSession(false);
  } else if (!isStandalone) {
    sessionStorage.setItem(SESSION_ROUTE_KEY, parsedHash.path);
    if (!isInitial || isSheetDismissedInSession()) {
      closeSheet(true);
    }
  }

  const token = ++routeRenderToken;
  const { path, params } = parseHash();
  const routeConfig = ROUTES[path] || ROUTES[DEFAULT_ROUTE];

  if (activeView && typeof activeView.unmount === 'function') {
    try {
      activeView.unmount();
    } catch (err) {
      console.error('Error unmounting view:', err);
    }
    activeView = null;
  }

  renderRouteSkeleton(container, path);

  try {
    const [viewModule] = await Promise.all([
      routeConfig.load(),
      path === '/onboarding' ? Promise.resolve(true) : ensureDashboardAssets().catch(() => false)
    ]);
    if (token !== routeRenderToken) return;

    currentRoutePath = path;
    activeView = viewModule;
    syncDriveReconnectPill();

    const subtitleEl = document.getElementById('page-subtitle');
    if (subtitleEl) {
      subtitleEl.textContent = viewModule.title || routeConfig.title || '';
    }

    if (typeof viewModule.mount === 'function') {
      await viewModule.mount(container, params);
    }
  } catch (err) {
    if (token !== routeRenderToken) return;
    console.error('Failed to render route:', path, err);
    showAlert(`Gagal memuat halaman: ${err?.message || 'Kesalahan tidak diketahui'}`, 'danger');
  }
}

async function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  try {
    const hadController = Boolean(navigator.serviceWorker.controller);
    let reloading = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController || reloading) return;
      // Avoid interrupting active typing on the record form; it will pick up fresh code on next open.
      if (currentRoutePath === '/record' && document.activeElement?.matches?.('input, textarea, select')) return;
      reloading = true;
      window.location.reload();
    });

    const registration = await navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' });
    console.log('Service Worker registered with scope:', registration.scope);

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        registration.update().catch(() => {});
      }
    });
  } catch (error) {
    console.error('Service Worker registration failed:', error);
  }
}

function initNavbarOutsideClick() {
  const menuEl = document.getElementById('navbarSupportedContent');
  if (!menuEl) return;

  document.addEventListener('click', (event) => {
    if (!menuEl.classList.contains('show')) return;
    if (menuEl.contains(event.target)) return;
    if (event.target.closest?.('[data-bs-target="#navbarSupportedContent"]')) return;
    collapseNavbarMenu();
  });
}

function initGoogleAuthButton() {
  const btn = document.getElementById('btn-google-auth');
  if (!btn) return;

  syncGoogleAuthButton();

  btn.addEventListener('click', async () => {
    collapseNavbarMenu();

    if (gdrive.isSignedIn()) {
      gdrive.signOut();
      syncGoogleAuthButton();
      showAlert('Berhasil keluar dari Google Drive.', 'info');
      return;
    }

    if (!gdrive.isConfigured()) {
      navigate('/setting');
      showAlert('Masukkan Google Client ID terlebih dahulu di menu Pengaturan.', 'info');
      return;
    }

    btn.disabled = true;
    try {
      const res = await signInGoogleWithProtection();
      await syncGoogleAuthButton();
      if (res?.action !== 'cancelled') {
        showAlert('Berhasil masuk dan sinkronisasi Google Drive.', 'success');
      }
    } catch (err) {
      await syncGoogleAuthButton();
      showAlert(err?.message || 'Gagal masuk ke Google Drive.', 'danger');
    } finally {
      btn.disabled = false;
    }
  });

  window.addEventListener('aruslog:db-updated', syncGoogleAuthButton);
}

function syncDriveReconnectPill() {
  renderSyncStatus();
  const btn = document.getElementById('nav-record-btn');
  if (!btn) return;

  const needsSync =
    gdrive.isConfigured() &&
    !gdrive.isSignedIn() &&
    Boolean(gdrive.getUserProfile()) &&
    currentRoutePath !== '/onboarding';

  btn.classList.toggle('needs-sync', needsSync);
  const pending = needsSync ? gdrive.getSyncState().pendingDeltas || 0 : 0;
  const label = needsSync ? (pending > 0 ? `Sync Drive (${pending})` : 'Sync Drive') : 'Transaksi';
  btn.dataset.tooltip = label;
  btn.setAttribute('aria-label', needsSync ? 'Sinkronkan ulang Google Drive' : 'Catat Transaksi');
}

let lastVisibleSyncAt = 0;

/**
 * With an MCP server URL set, an expired token can be renewed silently via its refresh
 * cookie: try that before showing the Sync Drive button. (Timers are throttled in the
 * background, so the scheduled refresh often hasn't run when the user comes back.)
 */
let lastAlertedRelayStatus = null;
const RELAY_BROKEN = new Set(['outdated', 'server_config', 'unreachable']);

/** Say once (per new problem) why the MCP server could not renew the session. */
function alertRelayProblem() {
  const code = gdrive.getRelayStatus();
  if (!RELAY_BROKEN.has(code) || code === lastAlertedRelayStatus) return;
  lastAlertedRelayStatus = code;
  showAlert(`MCP Server gagal memperbarui sesi: ${gdrive.describeRelayStatus(code)}`, 'danger');
}

async function renewSessionThenUpdatePill() {
  if (!gdrive.isSignedIn() && gdrive.getUserProfile() && getAuthRelayUrl()) {
    if (!(await gdrive.trySilentRefresh().catch(() => false))) alertRelayProblem();
    else lastAlertedRelayStatus = null;
  }
  syncDriveReconnectPill();
}

/** Pull-to-refresh: sync with Drive (the source of truth), then redraw the current view. */
async function refreshFromDrive() {
  // Expired session + MCP server URL: renew silently first, then sync as usual.
  if (!gdrive.isSignedIn() && gdrive.getUserProfile() && getAuthRelayUrl()) {
    await gdrive.trySilentRefresh({ syncAfter: false }).catch(() => false);
  }
  if (gdrive.isSignedIn()) {
    try {
      const res = await gdrive.syncNow();
      lastVisibleSyncAt = Date.now();
      if (res?.status === 'offline') showAlert('Sedang offline. Menampilkan data di perangkat.', 'warning');
    } catch (err) {
      showAlert(`Gagal sinkronisasi: ${err?.message || err}`, 'danger');
    }
  } else if (gdrive.getUserProfile()) {
    syncDriveReconnectPill();
    if (getAuthRelayUrl() && RELAY_BROKEN.has(gdrive.getRelayStatus())) {
      showAlert(`MCP Server bermasalah: ${gdrive.describeRelayStatus()}`, 'danger');
    } else {
      showAlert('Sesi Google Drive berakhir. Ketuk Sync Drive untuk masuk lagi.', 'warning');
    }
  }
  // Don't redraw the entry form: it would throw away what the user is typing.
  if (currentRoutePath !== '/record' && currentRoutePath !== '/onboarding') {
    await renderCurrentRoute();
  }
}

// Android Chrome ignores -webkit-touch-callout: block the long-press link menu on nav links.
document.querySelector('nav')?.addEventListener('contextmenu', (e) => {
  if (e.target.closest('a, button')) e.preventDefault();
});

function initDriveReconnectPill() {
  const btn = document.getElementById('nav-record-btn');
  if (!btn) return;

  syncDriveReconnectPill();

  btn.addEventListener('click', async (e) => {
    if (!btn.classList.contains('needs-sync')) return;
    e.preventDefault();
    if (btn.dataset.busy === '1') return;
    btn.dataset.busy = '1';
    const iconEl = btn.querySelector('.nav-record-sync-icon');
    iconEl?.classList.add('fa-spin');
    try {
      // Silent renewal first (MCP server URL set). If the MCP server itself is broken, the
      // popup would fail too (it signs in through the same server): say why and stop.
      let res;
      if (await gdrive.trySilentRefresh().catch(() => false)) {
        res = { action: 'renewed' };
      } else if (getAuthRelayUrl() && RELAY_BROKEN.has(gdrive.getRelayStatus())) {
        lastAlertedRelayStatus = gdrive.getRelayStatus();
        showAlert(`MCP Server bermasalah: ${gdrive.describeRelayStatus()}`, 'danger');
        return;
      } else {
        res = await signInGoogleWithProtection();
      }
      if (res?.action !== 'cancelled') {
        showAlert('Google Drive tersinkronisasi.', 'success');
      }
    } catch (err) {
      showAlert(err?.message || 'Gagal menyambungkan Google Drive.', 'danger');
    } finally {
      delete btn.dataset.busy;
      iconEl?.classList.remove('fa-spin');
      await syncGoogleAuthButton();
      syncDriveReconnectPill();
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      renewSessionThenUpdatePill();
      // Pick up changes written elsewhere (e.g. by the MCP server) when returning to the app.
      if (gdrive.isSignedIn() && Date.now() - lastVisibleSyncAt > 2 * 60_000) {
        lastVisibleSyncAt = Date.now();
        gdrive.syncNow().catch(() => {});
      }
    }
  });
  window.addEventListener('aruslog:db-updated', syncDriveReconnectPill);
  // Token expiry (~1 hour) fires no event, so re-check periodically while the tab stays open.
  setInterval(renewSessionThenUpdatePill, 60_000);
}

function setupPwaInstall() {
  const banner = document.getElementById('pwa-install-banner');
  const installBtn = document.getElementById('btn-pwa-install');
  const dismissBtn = document.getElementById('btn-pwa-install-dismiss');
  if (!banner || !installBtn) return;

  const setBannerVisible = (visible) => {
    banner.classList.toggle('d-none', !visible);
  };

  if (window.matchMedia('(display-mode: standalone)').matches) {
    return;
  }

  window.addEventListener('beforeinstallprompt', (e) => {
    deferredInstallPrompt = e;
    if (sessionStorage.getItem('aruslog_install_dismissed') !== '1') {
      setBannerVisible(true);
    }
  });

  installBtn.addEventListener('click', async () => {
    if (!deferredInstallPrompt) return;
    deferredInstallPrompt.prompt();
    await deferredInstallPrompt.userChoice;
    deferredInstallPrompt = null;
    setBannerVisible(false);
  });

  dismissBtn?.addEventListener('click', () => {
    sessionStorage.setItem('aruslog_install_dismissed', '1');
    setBannerVisible(false);
  });

  window.addEventListener('appinstalled', () => {
    deferredInstallPrompt = null;
    setBannerVisible(false);
  });
}

function initThemeToggle() {
  const btn = document.getElementById('btn-theme-toggle');
  const metaTheme = document.getElementById('meta-theme-color');
  const THEME_KEY = 'aruslog_theme';
  const mq = window.matchMedia('(prefers-color-scheme: dark)');

  const applyTheme = (theme) => {
    const isDark = theme === 'dark';
    document.documentElement.setAttribute('data-bs-theme', isDark ? 'dark' : 'light');
    if (metaTheme) {
      metaTheme.setAttribute('content', isDark ? '#1e1e2e' : '#04a5e5');
    }
    if (btn) {
      const label = isDark ? 'Mode Terang' : 'Mode Gelap';
      btn.innerHTML = /*html*/ `<i class="fas ${isDark ? 'fa-sun' : 'fa-moon'}"></i>`;
      btn.setAttribute('title', label);
      btn.setAttribute('aria-label', label);
    }
  };

  const getCurrentTheme = () => {
    const saved = localStorage.getItem(THEME_KEY);
    if (saved === 'dark' || saved === 'light') return saved;
    return mq.matches ? 'dark' : 'light';
  };

  applyTheme(getCurrentTheme());

  btn?.addEventListener('click', () => {
    const next = document.documentElement.getAttribute('data-bs-theme') === 'dark' ? 'light' : 'dark';
    localStorage.setItem(THEME_KEY, next);
    applyTheme(next);
  });

  mq.addEventListener('change', () => {
    if (!localStorage.getItem(THEME_KEY)) {
      applyTheme(mq.matches ? 'dark' : 'light');
    }
  });
}

async function bootstrap() {
  document.body.classList.toggle('hide-amounts', localStorage.getItem('aruslog_hide_amounts') === '1');
  initNavbarOutsideClick();
  initNavSheet({
    onBeginCollapse: () => {
      if (currentRoutePath === '/onboarding' && typeof activeView?.mountUnderlyingRecord === 'function') {
        activeView.mountUnderlyingRecord();
      }
    },
    onCollapseFromOnboarding: () => {
      // Only when the sheet was collapsed on the onboarding screen itself. If the hash already
      // points elsewhere, renderCurrentRoute() is rendering that route and calls closeSheet();
      // with the sheet already shut, snapSheetTo() runs this synchronously, and navigating
      // again re-enters renderCurrentRoute() → closeSheet() → here: an endless microtask loop
      // that freezes the page (currentRoutePath is still '/onboarding' until the view mounts).
      if (currentRoutePath === '/onboarding' && parseHash().path === '/onboarding') {
        const savedRoute = sessionStorage.getItem(SESSION_ROUTE_KEY);
        if (savedRoute && savedRoute !== '/record' && ROUTES[savedRoute]) {
          navigate(savedRoute);
        } else {
          currentRoutePath = '/record';
          sessionStorage.setItem(SESSION_ROUTE_KEY, '/record');
          history.replaceState(null, '', '#/record');
        }
      }
    }
  });
  initThemeToggle();
  setupPwaInstall();
  registerWebMCP();

  const initResult = await earlyDbInit;
  if (initResult instanceof Error) {
    console.error('Database initialization failed:', initResult);
    showAlert(
      `Gagal menginisialisasi basis data lokal: ${initResult?.message || 'Kesalahan tidak diketahui'}`,
      'danger'
    );
  } else if (initResult?.schema?.newerThanSupported) {
    showAlert(
      'Basis data menggunakan skema lebih baru dari versi aplikasi ini. Silakan perbarui / muat ulang ArusLog.',
      'warning'
    );
  }

  initVoice();
  gdrive.enableAutoSave();
  enableLocalFileAutoSave();
  initGoogleAuthButton();
  initDriveReconnectPill();
  initPullToRefresh({ onRefresh: refreshFromDrive });
  // On open, bring in what changed elsewhere (MCP, other device): Drive is the source of truth.
  if (gdrive.isSignedIn()) {
    lastVisibleSyncAt = Date.now();
    gdrive.syncNow().catch(() => {});
  } else if (getAuthRelayUrl() && gdrive.getUserProfile()) {
    lastVisibleSyncAt = Date.now();
    gdrive.trySilentRefresh().then((ok) => ok || alertRelayProblem()).catch(() => {});
  }

  if (!window.location.hash) {
    if (!isSheetDismissedInSession()) {
      window.location.replace('#/onboarding');
    } else {
      const savedRoute = sessionStorage.getItem(SESSION_ROUTE_KEY);
      const target = savedRoute && ROUTES[savedRoute] && savedRoute !== '/onboarding' ? savedRoute : '/record';
      window.location.replace(`#${target}`);
    }
  }

  await renderCurrentRoute(true);
  setLoading(false);
  registerServiceWorker();
}

window.ArusLogApp = {
  setDriveStatus,
  navigate,
  getCurrentRoute
};

document.addEventListener('DOMContentLoaded', bootstrap);
window.addEventListener('hashchange', () => renderCurrentRoute(false));
