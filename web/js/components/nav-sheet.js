import { db } from '../db/client.js';
import {
  connectLocalDirectory,
  connectLocalSqliteFile,
  getConnectedLocalFile,
  isDirectoryPickerSupported,
  isFileSystemAccessSupported
} from '../db/local-file.js';
import * as gdrive from '../sync/gdrive.js';
import { signInGoogleWithProtection } from '../sync/guard.js';
import * as rekeningModel from '../models/rekening.js';
import * as transaksiModel from '../models/transaksi.js';
import { APP_CONFIG } from '../config.js';
import { ensureDashboardAssets, formatDBDate, formatIDR, showAlert } from '../utils.js';

export const SESSION_DISMISSED_KEY = 'aruslog_sheet_dismissed';
export const SESSION_FORCE_ONBOARDING_KEY = 'aruslog_force_onboarding';
export const STORAGE_MODE_KEY = 'aruslog_storage_mode';

let currentP = 1;
let animFrameId = null;
let backdropEl = null;
let heroWrapEl = null;
let heroIconEl = null;
let heroWordmarkEl = null;
let cachedBtnRect = null;
let cachedImgRect = null;
let startIconWidth = 135;
let initialized = false;
let contentAbort = null;
let onBeginCollapseCallback = null;
let onCollapseRouteCallback = null;
let storageConfigured = false;
let storageCheckPromise = null;
let dragHintTimer = null;
let isDraggingNow = false;
let lastRenderedMode = null;
let sheetAnimTimer = null;

function clearDragHint() {
  if (dragHintTimer) {
    clearTimeout(dragHintTimer);
    dragHintTimer = null;
  }
}

function playDragHintOnce() {
  if (isDraggingNow || animFrameId || !storageConfigured || currentP > 0.01 || document.hidden) return;
  measureMorphTargets();
  const startTime = performance.now();
  const duration = 620;
  const peakP = 0.055;
  const step = (now) => {
    if (isDraggingNow || !storageConfigured) {
      animFrameId = null;
      return;
    }
    const t = clamp((now - startTime) / duration, 0, 1);
    const p = Math.sin(t * Math.PI) * peakP;
    applyProgress(p);
    if (t < 1) {
      animFrameId = requestAnimationFrame(step);
    } else {
      animFrameId = null;
      applyProgress(0);
      scheduleDragHint();
    }
  };
  animFrameId = requestAnimationFrame(step);
}

function scheduleDragHint() {
  clearDragHint();
  if (!storageConfigured || currentP > 0.01) return;
  const delayMs = 3800 + Math.random() * 3400;
  dragHintTimer = setTimeout(() => {
    dragHintTimer = null;
    playDragHintOnce();
  }, delayMs);
}

function clamp(val, min, max) {
  return Math.min(max, Math.max(min, val));
}

export function isSheetDismissedInSession() {
  return sessionStorage.getItem(SESSION_DISMISSED_KEY) === '1';
}

export function markSheetDismissedInSession() {
  sessionStorage.setItem(SESSION_DISMISSED_KEY, '1');
  sessionStorage.removeItem(SESSION_FORCE_ONBOARDING_KEY);
}

export function clearSheetDismissedInSession(forceOnboarding = false) {
  sessionStorage.removeItem(SESSION_DISMISSED_KEY);
  if (forceOnboarding) {
    sessionStorage.setItem(SESSION_FORCE_ONBOARDING_KEY, '1');
  }
}

export async function refreshStorageConfigured() {
  if (sessionStorage.getItem(SESSION_FORCE_ONBOARDING_KEY) === '1') {
    storageConfigured = false;
    return false;
  }
  try {
    if (localStorage.getItem(STORAGE_MODE_KEY)) {
      storageConfigured = true;
      return true;
    }
    if (gdrive.isSignedIn()) {
      storageConfigured = true;
      return true;
    }
    const localFile = await getConnectedLocalFile().catch(() => null);
    if (localFile?.name) {
      storageConfigured = true;
      return true;
    }
    const accounts = await rekeningModel.getAll().catch(() => []);
    storageConfigured = Array.isArray(accounts) && accounts.length > 0;
  } catch {
    storageConfigured = false;
  }
  return storageConfigured;
}

function shouldShowHeroMorph() {
  return true;
}

export function getSheetProgress() {
  return currentP;
}

export function isSheetOpen() {
  return currentP < 0.65;
}

function getElements() {
  return {
    navbar: document.getElementById('main-navbar'),
    handle: document.getElementById('nav-sheet-handle'),
    body: document.getElementById('nav-sheet-body'),
    recordBtn: document.getElementById('nav-record-btn'),
    recordBtnImg: document.querySelector('#nav-record-btn img')
  };
}

function ensureBackdrop() {
  if (backdropEl && document.body.contains(backdropEl)) return backdropEl;

  backdropEl = document.createElement('div');
  backdropEl.id = 'nav-sheet-backdrop';
  backdropEl.className = 'nav-sheet-backdrop';
  document.body.appendChild(backdropEl);

  heroWrapEl = document.createElement('div');
  heroWrapEl.className = 'nav-sheet-hero';
  heroWrapEl.id = 'nav-sheet-hero';
  heroWrapEl.innerHTML = /*html*/ `
    <img src="./assets/img/icon.svg" alt="ArusLog Icon" class="nav-sheet-hero-icon" id="nav-sheet-hero-icon">
    <div class="nav-sheet-hero-wordmark" id="nav-sheet-hero-wordmark">
      <span>Arus</span><span style="color: var(--primary-color); font-style: italic;">Log</span>
    </div>
  `;
  document.body.appendChild(heroWrapEl);
  heroIconEl = heroWrapEl.querySelector('#nav-sheet-hero-icon');
  heroWordmarkEl = heroWrapEl.querySelector('#nav-sheet-hero-wordmark');

  backdropEl.addEventListener('click', () => {
    if (storageConfigured && currentP < 0.9) {
      snapSheetTo(1);
    }
  });

  return backdropEl;
}

function measureMorphTargets() {
  const { navbar, recordBtn, recordBtnImg } = getElements();
  if (!heroIconEl || !recordBtn || !recordBtnImg) return;

  const vw = document.documentElement.clientWidth || window.innerWidth;
  startIconWidth = vw >= 768 ? Math.min(206, vw * 0.275) : Math.max(140, Math.min(194, vw * 0.375));

  const btnRect = recordBtn.getBoundingClientRect();
  const imgRect = recordBtnImg.getBoundingClientRect();
  const nbRect = navbar?.getBoundingClientRect();
  const navCenterX = nbRect && nbRect.width > 0 ? nbRect.left + nbRect.width * 0.5 : vw * 0.5;
  if (btnRect.width > 0 && btnRect.height > 0) {
    cachedBtnRect = {
      left: navCenterX - btnRect.width * 0.5,
      top: btnRect.top,
      width: btnRect.width,
      height: btnRect.height
    };
  } else {
    cachedBtnRect = {
      left: navCenterX - 29,
      top: window.innerHeight - 96 - 12,
      width: 58,
      height: 58
    };
  }

  if (imgRect.width > 0 && imgRect.height > 0) {
    cachedImgRect = imgRect;
  } else {
    cachedImgRect = {
      width: 32,
      height: 32
    };
  }
}

function easeOutExpo(t) {
  return t >= 1 ? 1 : 1 - Math.pow(2, -10 * t);
}

function easeInExpo(t) {
  return t <= 0 ? 0 : Math.pow(2, 10 * (t - 1));
}

function easeOutCubic(t) {
  return 1 - Math.pow(1 - t, 3);
}

function easeInOutCubic(t) {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

function easeInOutSplit(t, split = 0.5) {
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  if (t < split) return split * Math.pow(t / split, 2);
  return 1 - (1 - split) * Math.pow((1 - t) / (1 - split), 2);
}

function applyRubberBand(rawP) {
  if (rawP < 0) {
    const over = -rawP;
    return -(over * 0.38) / (1 + over * 2.7);
  }
  if (rawP > 1) {
    const over = rawP - 1;
    // Navbar sits at bottom edge, so allow only a subtle downward squish
    return 1 + (over * 0.16) / (1 + over * 2.6);
  }
  return rawP;
}

function applyProgress(p) {
  currentP = clamp(p, -0.15, 1.07);
  const pClamped = clamp(currentP, 0, 1);
  const { navbar, body } = getElements();
  const backdrop = ensureBackdrop();
  const showHero = shouldShowHeroMorph();

  if (pClamped > 0.06 && document.body.classList.contains('onboard-initial')) {
    document.body.classList.remove('onboard-initial');
    if (typeof onBeginCollapseCallback === 'function') {
      onBeginCollapseCallback();
    }
  } else if (
    pClamped <= 0.005 &&
    (window.location.hash === '' || (window.location.hash || '').startsWith('#/onboarding'))
  ) {
    document.body.classList.add('onboard-initial');
  }

  if (navbar) {
    const navItemsEased = easeOutCubic(clamp((pClamped - 0.72) / 0.28, 0, 1));
    const navItemsScale = 1 + 0.18 * (1 - navItemsEased);
    const bodyFadeT = clamp(pClamped / 0.48, 0, 1);
    const bodyOpacity = 1 - bodyFadeT * bodyFadeT;
    const bodyY = easeOutCubic(bodyFadeT) * 44;
    const overdragDownPx = currentP > 1 ? Math.min(10, (currentP - 1) * 140) : 0;

    navbar.style.setProperty('--sheet-p', Math.min(1, currentP).toFixed(4));
    navbar.style.setProperty('--sheet-overdrag-y', `${overdragDownPx.toFixed(2)}px`);
    navbar.style.setProperty('--nav-items-opacity', navItemsEased.toFixed(3));
    navbar.style.setProperty('--nav-items-scale', navItemsScale.toFixed(4));
    navbar.style.setProperty('--sheet-body-opacity', bodyOpacity.toFixed(3));
    navbar.style.setProperty('--sheet-body-y', `${bodyY.toFixed(1)}px`);
    navbar.dataset.sheetOpen = pClamped < 0.65 ? 'true' : 'false';
    navbar.classList.toggle('is-hero-morphing', showHero && pClamped < 0.995);
  }
  const isSheetCollapsed = pClamped >= 0.65;
  if (body) {
    body.setAttribute('aria-hidden', isSheetCollapsed ? 'true' : 'false');
    body.inert = isSheetCollapsed;
  }
  const appView = document.getElementById('app-view');
  if (appView) {
    appView.inert = !isSheetCollapsed;
    if (!isSheetCollapsed) {
      appView.setAttribute('aria-hidden', 'true');
    } else {
      appView.removeAttribute('aria-hidden');
    }
  }

  backdrop.classList.toggle('is-active', pClamped < 0.98);
  backdrop.classList.toggle('is-onboarding', showHero);

  if (!showHero) {
    backdrop.style.opacity = String(clamp(1 - pClamped, 0, 1));
    if (heroWrapEl) heroWrapEl.style.display = 'none';
    return;
  }

  backdrop.style.opacity = String(clamp(1 - easeInExpo(pClamped), 0, 1));
  if (heroWrapEl) {
    heroWrapEl.style.display = pClamped < 0.995 ? 'flex' : 'none';
    if (!cachedBtnRect || !cachedImgRect) {
      measureMorphTargets();
    }

    const vw = document.documentElement.clientWidth || window.innerWidth;
    const vh = window.innerHeight;
    const nbRect = navbar?.getBoundingClientRect();
    const cardCenterX = nbRect && nbRect.width > 0 ? nbRect.left + nbRect.width * 0.5 : vw * 0.5;
    const expandedSheetH = storageConfigured
      ? Math.min(335, Math.max(285, vh * 0.41))
      : Math.min(370, Math.max(320, vh * 0.47));
    const areaH = Math.max(220, vh - expandedSheetH);
    const target = cachedBtnRect || { left: cardCenterX - 29, top: vh - 108, width: 58, height: 58 };
    const targetLeft = cardCenterX - target.width * 0.5;
    const targetImgW = cachedImgRect?.width || 32;

    // Sequence:
    // 0..0.20: only the card moves; logo & full-screen bg stay still
    // 0.20..0.275: fixed wordmark fades out via opacity only (never moves/clips)
    // 0.32..1.00: logo size shrinks slightly delayed as circle forms
    // >0.30: container shrinks continuously with easeOutExpo
    // 0.30..1.00: glides down with easeInOutSplit peaking at 0.60
    // 0.35..0.85: border & shadow fade in with easeInOutCubic
    const wordFadeP = clamp((pClamped - 0.2) / 0.075, 0, 1);
    const logoSizeP = clamp((pClamped - 0.32) / 0.68, 0, 1);
    const shrinkP = clamp((pClamped - 0.3) / 0.7, 0, 1);
    const borderP = easeInOutCubic(clamp((pClamped - 0.35) / 0.5, 0, 1));
    const moveToNavP = easeInOutSplit(shrinkP, (0.6 - 0.3) / 0.7);

    const shrinkEased = easeOutExpo(shrinkP);
    const curveEased = easeOutExpo(clamp(shrinkP * 1.8, 0, 1));

    const curW = vw + (target.width - vw) * shrinkEased;
    const curH = vh + (target.height - vh) * shrinkEased;

    const originOffsetY = (areaH * 0.52 - vh * 0.5) * 0.18 * Math.sin(clamp(shrinkP / 0.57, 0, 1) * Math.PI);
    const centerY = vh * 0.5 + originOffsetY - curH * 0.5;
    const curL = cardCenterX - curW * 0.5;
    const curT = centerY + (target.top - centerY) * moveToNavP;

    const radiusPx = Math.min(curW, curH) * 0.5 * curveEased;
    const borderPx = 4 * borderP;
    const shadowAlpha = Math.round(25 * borderP);

    heroWrapEl.style.zIndex = pClamped >= 0.5 ? '1032' : '1026';
    heroWrapEl.style.left = `${curL.toFixed(1)}px`;
    heroWrapEl.style.top = `${curT.toFixed(1)}px`;
    heroWrapEl.style.width = `${curW.toFixed(1)}px`;
    heroWrapEl.style.height = `${curH.toFixed(1)}px`;
    heroWrapEl.style.borderRadius = `${radiusPx.toFixed(1)}px`;
    heroWrapEl.style.border = borderPx > 0.1 ? `${borderPx.toFixed(2)}px solid var(--primary-color)` : 'none';
    heroWrapEl.style.boxShadow =
      shadowAlpha > 0
        ? `0px -2px 6px 5px color-mix(in srgb, var(--shadow-color, var(--black-color)) ${shadowAlpha}%, transparent)`
        : 'none';
    heroWrapEl.style.gap = '0px';

    // Offset Y keeps logo at areaH*0.46 while container is full-screen, then settles to 0 (centered in circle) by ~0.60
    const containerCenterY = curT + curH * 0.5;
    const desiredLogoY = areaH * 0.46;
    const logoStartOffsetY = desiredLogoY - containerCenterY;
    const centerSettleP = clamp((pClamped - 0.2) / 0.4, 0, 1);
    const curOffsetY = logoStartOffsetY * (1 - easeOutCubic(centerSettleP));

    if (heroIconEl) {
      const iconW = startIconWidth + (targetImgW - startIconWidth) * easeOutCubic(logoSizeP);
      const opticalOffsetX = iconW * 0.045 * (1 - easeOutCubic(logoSizeP));
      heroIconEl.style.width = `${iconW.toFixed(1)}px`;
      heroIconEl.style.height = 'auto';
      heroIconEl.style.transform = `translate3d(${opticalOffsetX.toFixed(1)}px, ${curOffsetY.toFixed(1)}px, 0)`;
    }

    if (heroWordmarkEl) {
      const wordOpacity = clamp(1 - wordFadeP, 0, 1);
      heroWordmarkEl.style.position = 'fixed';
      heroWordmarkEl.style.left = `${cardCenterX.toFixed(1)}px`;
      heroWordmarkEl.style.top = `${(desiredLogoY + startIconWidth * 0.46).toFixed(1)}px`;
      heroWordmarkEl.style.transform = 'translateX(-50%)';
      heroWordmarkEl.style.opacity = wordOpacity.toFixed(3);
      heroWordmarkEl.style.maxHeight = 'none';
      heroWordmarkEl.style.overflow = 'visible';
      heroWordmarkEl.style.pointerEvents = 'none';
    }
  }
}

export function snapSheetTo(targetP, durationMs = 320, initialVelocityP = 0) {
  if (animFrameId) {
    cancelAnimationFrame(animFrameId);
    animFrameId = null;
  }

  const startP = currentP;
  const destP = clamp(targetP, 0, 1);
  if (Math.abs(destP - startP) < 0.005 || durationMs <= 0) {
    applyProgress(destP);
    if (destP === 0) {
      clearSheetDismissedInSession(false);
    } else if (destP === 1) {
      markSheetDismissedInSession();
      if (typeof onCollapseRouteCallback === 'function') {
        onCollapseRouteCallback();
      }
    }
    return;
  }

  const { body: snapBody } = getElements();
  if (snapBody) {
    snapBody.style.transition = '';
    snapBody.style.opacity = '';
    snapBody.style.transform = '';
  }

  if (destP === 0) {
    refreshSheetContent();
  }
  measureMorphTargets();

  const x0 = startP - destP;
  const v0 = clamp(initialVelocityP, -4.5, 4.5);
  const isTapOrClick = Math.abs(v0) < 0.25;
  const omega = isTapOrClick ? 7.3 : 9.0;
  const zeta = isTapOrClick ? 0.78 : 0.74;
  const omegaD = omega * Math.sqrt(1 - zeta * zeta);
  const A = x0;
  const B = (v0 + zeta * omega * x0) / omegaD;

  const startTime = performance.now();
  const tick = (now) => {
    const tSec = Math.max(0, (now - startTime) / 1000);
    const env = Math.exp(-zeta * omega * tSec);
    const offset = env * (A * Math.cos(omegaD * tSec) + B * Math.sin(omegaD * tSec));
    const vel =
      env *
      ((B * omegaD - A * zeta * omega) * Math.cos(omegaD * tSec) -
        (A * omegaD + B * zeta * omega) * Math.sin(omegaD * tSec));

    if (tSec >= 1.3 || (tSec > 0.33 && Math.abs(offset) < 0.0015 && Math.abs(vel) < 0.02)) {
      animFrameId = null;
      applyProgress(destP);
      if (destP === 0) {
        clearSheetDismissedInSession(false);
      } else if (destP === 1) {
        markSheetDismissedInSession();
        if (typeof onCollapseRouteCallback === 'function') {
          onCollapseRouteCallback();
        }
        if (storageConfigured && lastRenderedMode !== 'dashboard') {
          refreshSheetContent();
        }
      }
      return;
    }

    applyProgress(destP + offset);
    animFrameId = requestAnimationFrame(tick);
  };
  animFrameId = requestAnimationFrame(tick);
}

function buildTodayFlowBar(totalInc, totalExp) {
  const total = totalInc + totalExp;
  if (total <= 0) {
    return '<div class="small onboard-muted text-center pt-1">Belum ada transaksi hari ini</div>';
  }
  const incPct = Math.round((totalInc / total) * 100);
  return /*html*/ `
    <div class="mt-2" style="height: 6px; border-radius: 999px; background: rgba(251,251,251,0.28); overflow: hidden;" aria-hidden="true">
      <div style="width: ${incPct}%; height: 100%; background: #fbfbfb; border-radius: 999px;"></div>
    </div>
  `;
}

async function renderDashboardSummarySheet(body, signal) {
  body.innerHTML = /*html*/ `
    <h5 class="onboard-title mb-0 text-center">Arus kas</h5>
    <p class="small onboard-muted text-center mb-1">Hari ini</p>
    <div class="nav-sheet-summary-card pb-3 pt-4 my-2" id="nav-sheet-summary-box">
      <div class="d-flex justify-content-between mb-3 align-items-center small">
        <span class="onboard-muted"><i class="fas fa-arrow-down me-1"></i><strong class="text-white ms-1" id="nav-sheet-income">-</strong></span>
        <span class="onboard-muted"><i class="fas fa-arrow-up me-1"></i><strong class="text-white ms-1" id="nav-sheet-expense">-</strong></span>
      </div>
      <div id="nav-sheet-mini-chart"></div>
    </div>
    <div class="w-100 mt-1" style="max-width: 360px;">
      <button type="button" id="btn-sheet-dashboard" class="btn onboard-btn-primary w-100 rounded-3 py-2 fw-semibold">
        <i class="fas fa-chart-pie me-2"></i>Dashboard
      </button>
    </div>
  `;

  body.querySelector('#btn-sheet-dashboard')?.addEventListener(
    'click',
    () => {
      markSheetDismissedInSession();
      snapSheetTo(1);
      window.location.hash = '#/transactions';
    },
    { signal }
  );

  await fillDashboardSummary(body, signal);
}

/** Today's totals only (no re-render), so data changes can refresh them in place. */
async function fillDashboardSummary(body, signal) {
  try {
    const today = formatDBDate(new Date());
    const cashflow = await transaksiModel.cashFlowGraph(today, today);
    if (signal.aborted) return;

    let totalInc = 0;
    let totalExp = 0;
    for (const row of cashflow || []) {
      const val = Number(row.trans || 0);
      if (row.jenis_transaksi === 'Pemasukan') totalInc += val;
      else if (row.jenis_transaksi === 'Pengeluaran') totalExp += val;
    }

    const incEl = body.querySelector('#nav-sheet-income');
    const expEl = body.querySelector('#nav-sheet-expense');
    const chartEl = body.querySelector('#nav-sheet-mini-chart');
    if (incEl) incEl.textContent = formatIDR(totalInc);
    if (expEl) expEl.textContent = formatIDR(totalExp);
    if (chartEl) chartEl.innerHTML = buildTodayFlowBar(totalInc, totalExp);
  } catch {
    const incEl = body.querySelector('#nav-sheet-income');
    if (incEl) incEl.textContent = '-';
  }
}

function renderOnboardingSheet(body, signal) {
  const fsSupported = isFileSystemAccessSupported();
  const dirSupported = isDirectoryPickerSupported();
  const hasGoogleConfig = gdrive.isConfigured();

  body.innerHTML = /*html*/ `
    <h5 class="onboard-title mb-0 text-center">Selamat Datang</h5>
    <p class="small onboard-muted text-center mb-2" style="max-width: 320px;">
      Catat cashflow &amp; keuangan pribadi, lokal atau sinkronisasi Google Drive.
    </p>

    <div class="w-100 d-flex flex-column gap-2" style="max-width: 360px;">
      ${
        hasGoogleConfig
          ? /*html*/ `<button type="button" id="btn-onboard-google" class="btn onboard-btn-primary w-100 rounded-3 py-3 fw-semibold">
        <i class="fab fa-google me-2" aria-hidden="true"></i>Dengan Google
      </button>`
          : ''
      }

      <button type="button" id="btn-onboard-new" class="btn ${hasGoogleConfig ? 'onboard-btn-outline' : 'onboard-btn-primary'} w-100 rounded-3 py-3 fw-semibold">
        <i class="fas fa-bolt me-2" aria-hidden="true"></i>Simpan di Browser
      </button>

      <div class="text-center small onboard-muted mt-1">
        Atau <a href="#" id="btn-onboard-local" class="onboard-link text-decoration-underline">lokal</a>
      </div>
      <input type="file" id="onboard-sqlite-input" accept=".sqlite,.sqlite3,.db" class="d-none">
    </div>

    <div class="d-flex align-items-center gap-3 mt-2 small">
      <a href="./privacy.html" class="onboard-link text-decoration-none">
        <i class="fas fa-shield-alt me-1"></i>Privasi
      </a>
      <span class="onboard-muted">&middot;</span>
      <a href="${APP_CONFIG.repo}" target="_blank" rel="noopener noreferrer" class="onboard-link text-decoration-none">
        <i class="fab fa-github me-1"></i>GitHub
      </a>
    </div>
  `;

  const btnLocal = body.querySelector('#btn-onboard-local');
  const fileInput = body.querySelector('#onboard-sqlite-input');
  const btnGoogle = body.querySelector('#btn-onboard-google');
  const btnNew = body.querySelector('#btn-onboard-new');

  const transitionBodyHtml = async (html) => {
    body.style.transition = 'opacity 0.14s ease, transform 0.14s ease';
    body.style.opacity = '0';
    body.style.transform = 'scale(0.97)';
    await new Promise((r) => setTimeout(r, 140));
    if (signal.aborted) return;
    body.innerHTML = html;
    body.style.transition = 'none';
    body.style.opacity = '0';
    body.style.transform = 'scale(0.96)';
    void body.offsetWidth;
    body.style.transition =
      'opacity 0.22s cubic-bezier(0.22, 1, 0.36, 1), transform 0.22s cubic-bezier(0.22, 1, 0.36, 1)';
    body.style.opacity = '1';
    body.style.transform = 'scale(1)';
    await new Promise((r) => setTimeout(r, 220));
    if (signal.aborted) return;
    body.style.transition = '';
    body.style.opacity = '';
    body.style.transform = '';
  };

  const showLoading = (message = 'Menyiapkan aplikasi...') =>
    transitionBodyHtml(/*html*/ `
      <div class="d-flex flex-column align-items-center justify-content-center gap-3 py-4 text-center" style="min-height: 200px;">
        <div class="spinner-border" style="color: #fbfbfb; width: 3rem; height: 3rem; border-width: 0.28em;" role="status" aria-hidden="true"></div>
        <div class="onboard-title fs-6 fw-semibold" style="color: #fbfbfb;">${message}</div>
      </div>
    `);

  const showDone = (message = 'Siap digunakan!') =>
    transitionBodyHtml(/*html*/ `
      <div class="d-flex flex-column align-items-center justify-content-center gap-3 py-4 text-center" style="min-height: 200px;">
        <i class="fas fa-circle-check" style="color: #fbfbfb; font-size: 3rem;" aria-hidden="true"></i>
        <div class="onboard-title fs-6 fw-semibold" style="color: #fbfbfb;">${message}</div>
      </div>
    `);

  const finishOnboarding = async (mode) => {
    localStorage.setItem(STORAGE_MODE_KEY, mode);
    sessionStorage.removeItem(SESSION_FORCE_ONBOARDING_KEY);
    storageConfigured = true;
    await showLoading('Menyiapkan komponen aplikasi...');
    if (signal.aborted) return;
    await ensureDashboardAssets().catch(() => {});
    if (signal.aborted) return;
    await showDone('Siap digunakan!');
    if (signal.aborted) return;
    await new Promise((r) => setTimeout(r, 380));
    if (signal.aborted) return;
    const { navbar } = getElements();
    if (navbar) {
      navbar.dataset.sheetLocked = 'false';
      navbar.style.setProperty('--sheet-expanded-h', 'clamp(285px, 41dvh, 335px)');
    }
    snapSheetTo(1);
  };

  btnLocal?.addEventListener(
    'click',
    async (e) => {
      e.preventDefault();
      if (!fsSupported) {
        fileInput?.click();
        return;
      }
      if (btnLocal.dataset.busy === '1') return;

      let mode = 'file';
      if (dirSupported && window.Swal?.fire) {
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

      btnLocal.dataset.busy = '1';
      showLoading('Menghubungkan penyimpanan lokal...');
      try {
        if (mode === 'folder') {
          const res = await connectLocalDirectory();
          showAlert(`Terhubung ke folder lokal: ${res.name}`, 'success');
        } else {
          const res = await connectLocalSqliteFile();
          showAlert(`Terhubung ke file lokal: ${res.name}`, 'success');
        }
        await finishOnboarding('local');
      } catch (err) {
        if (err?.name !== 'AbortError' && !String(err?.message || '').includes('dibatalkan')) {
          showAlert(err?.message || 'Gagal menghubungkan penyimpanan lokal.', 'danger');
        }
        if (!signal.aborted) renderOnboardingSheet(body, signal);
      }
    },
    { signal }
  );

  fileInput?.addEventListener(
    'change',
    async () => {
      const file = fileInput.files?.[0];
      if (!file) return;
      showLoading('Memuat basis data lokal...');
      try {
        const bytes = new Uint8Array(await file.arrayBuffer());
        await db.importDb(bytes);
        showAlert(`Basis data "${file.name}" berhasil dimuat.`, 'success');
        await finishOnboarding('local');
      } catch (err) {
        showAlert(err?.message || 'Gagal mengimpor file SQLite.', 'danger');
        if (!signal.aborted) renderOnboardingSheet(body, signal);
      }
    },
    { signal }
  );

  btnGoogle?.addEventListener(
    'click',
    async () => {
      if (!gdrive.isConfigured()) {
        sessionStorage.setItem('aruslog_allow_setting', '1');
        markSheetDismissedInSession();
        refreshSheetContent();
        snapSheetTo(1);
        showAlert('Atur Google Client ID terlebih dahulu untuk masuk ke Google Drive.', 'info');
        window.location.hash = '#/setting';
        return;
      }
      showLoading('Menghubungkan ke Google Drive...');
      try {
        const res = await signInGoogleWithProtection();
        if (res?.action === 'cancelled') {
          if (!signal.aborted) renderOnboardingSheet(body, signal);
          return;
        }
        showAlert('Berhasil masuk dan sinkronisasi Google Drive.', 'success');
        await finishOnboarding('gdrive');
      } catch (err) {
        showAlert(err?.message || 'Gagal masuk ke Google Drive.', 'danger');
        if (!signal.aborted) renderOnboardingSheet(body, signal);
      }
    },
    { signal }
  );

  btnNew?.addEventListener(
    'click',
    async () => {
      showAlert('Penyimpanan browser siap digunakan.', 'success');
      await finishOnboarding('opfs');
    },
    { signal }
  );
}

// Keep the summary current when data changes (local edit, Drive sync, other tab).
let summaryRefreshTimer = null;
function scheduleSummaryRefresh() {
  clearTimeout(summaryRefreshTimer);
  summaryRefreshTimer = setTimeout(() => {
    const { body } = getElements();
    if (lastRenderedMode !== 'dashboard' || !body?.querySelector('#nav-sheet-summary-box')) return;
    fillDashboardSummary(body, contentAbort?.signal || new AbortController().signal);
  }, 300);
}
db.onWrite(scheduleSummaryRefresh);
window.addEventListener('aruslog:db-updated', scheduleSummaryRefresh);

export async function refreshSheetContent() {
  const { body, navbar } = getElements();
  if (!body) return;

  if (contentAbort) contentAbort.abort();
  contentAbort = new AbortController();
  const { signal } = contentAbort;

  storageCheckPromise = refreshStorageConfigured();
  const configured = await storageCheckPromise;
  if (signal.aborted) return;

  const nextMode = configured ? 'dashboard' : 'onboarding';
  const shouldTransition = Boolean(
    lastRenderedMode && lastRenderedMode !== nextMode && currentP < 0.5 && body.innerHTML.trim() !== ''
  );
  lastRenderedMode = nextMode;

  if (shouldTransition) {
    if (navbar) {
      navbar.classList.add('is-animating');
      clearTimeout(sheetAnimTimer);
      sheetAnimTimer = setTimeout(() => {
        navbar.classList.remove('is-animating');
      }, 380);
    }
    body.style.transition = 'opacity 0.16s ease, transform 0.16s ease';
    body.style.opacity = '0';
    body.style.transform = 'translateY(10px)';
    await new Promise((r) => setTimeout(r, 160));
    if (signal.aborted) return;
  }

  if (navbar) {
    navbar.dataset.sheetLocked = configured ? 'false' : 'true';
    navbar.style.setProperty(
      '--sheet-expanded-h',
      configured ? 'clamp(285px, 41dvh, 335px)' : 'clamp(320px, 47dvh, 370px)'
    );
  }

  if (configured) {
    renderDashboardSummarySheet(body, signal);
    if (currentP <= 0.01) scheduleDragHint();
  } else {
    clearDragHint();
    renderOnboardingSheet(body, signal);
  }

  if (shouldTransition) {
    body.style.transition = 'none';
    body.style.opacity = '0';
    body.style.transform = 'translateY(-10px)';
    void body.offsetWidth;
    body.style.transition =
      'opacity 0.65s cubic-bezier(0.22, 1, 0.36, 1), transform 0.65s cubic-bezier(0.22, 1, 0.36, 1)';
    body.style.opacity = '1';
    body.style.transform = 'translateY(0px)';
    setTimeout(() => {
      if (signal.aborted) return;
      body.style.transition = '';
      body.style.opacity = '';
      body.style.transform = '';
    }, 680);
  }
}

export function openSheet(animate = true) {
  clearSheetDismissedInSession(false);
  refreshSheetContent();
  if (animate) snapSheetTo(0, 320);
  else {
    measureMorphTargets();
    applyProgress(0);
  }
}

export function closeSheet(animate = true) {
  if (animate) snapSheetTo(1, 320);
  else applyProgress(1);
}

export function initNavSheet({ onBeginCollapse, onCollapseFromOnboarding } = {}) {
  onBeginCollapseCallback = onBeginCollapse || null;
  onCollapseRouteCallback = onCollapseFromOnboarding || null;
  if (initialized) return;
  initialized = true;

  const { navbar, handle } = getElements();
  if (!navbar || !handle) return;

  ensureBackdrop();
  const startOpen = !isSheetDismissedInSession();
  refreshSheetContent();
  applyProgress(startOpen ? 0 : 1);

  let dragging = false;
  let pendingDrag = false;
  let startedOnHandle = false;
  let suppressClick = false;
  let startY = 0;
  let startP = 1;
  let lastY = 0;
  let lastTime = 0;
  let velocityY = 0;
  let activePointerId = null;

  const getDragRange = () => Math.max(200, window.innerHeight * 0.54 - 96);

  const onPointerDown = (e) => {
    if (!storageConfigured && currentP < 0.65) return;
    if (e.button !== undefined && e.button !== 0) return;
    const isHandle = Boolean(e.target.closest('#nav-sheet-handle'));
    const isInteractive = Boolean(e.target.closest('a, button, input, select, textarea, .nav-sheet-body'));

    if (!isHandle && isInteractive && currentP < 0.65) return;
    if (animFrameId) {
      cancelAnimationFrame(animFrameId);
      animFrameId = null;
    }

    activePointerId = e.pointerId;
    startedOnHandle = isHandle;
    pendingDrag = true;
    dragging = isHandle;
    isDraggingNow = isHandle;
    clearDragHint();
    startY = e.clientY;
    lastY = e.clientY;
    lastTime = performance.now();
    velocityY = 0;
    startP = currentP;

    if (isHandle) {
      measureMorphTargets();
      try {
        handle.setPointerCapture?.(e.pointerId);
      } catch {}
    }
  };

  const onPointerMove = (e) => {
    if (!pendingDrag || e.pointerId !== activePointerId) return;
    const dy = e.clientY - startY;

    if (!dragging) {
      if (Math.abs(dy) < 8) return;
      dragging = true;
      isDraggingNow = true;
      suppressClick = true;
      if (startP >= 0.95 && dy < 0) {
        refreshSheetContent();
      }
      measureMorphTargets();
      try {
        navbar.setPointerCapture?.(e.pointerId);
      } catch {}
    }

    const now = performance.now();
    const dt = Math.max(1, now - lastTime);
    velocityY = (e.clientY - lastY) / dt;
    lastY = e.clientY;
    lastTime = now;

    const rawP = startP + dy / getDragRange();
    applyProgress(applyRubberBand(rawP));
  };

  const onPointerUp = (e) => {
    if (!pendingDrag || e.pointerId !== activePointerId) return;
    const dy = e.clientY - startY;
    const wasDragging = dragging;
    pendingDrag = false;
    dragging = false;
    isDraggingNow = false;
    activePointerId = null;

    if (startedOnHandle && Math.abs(dy) < 6) {
      snapSheetTo(startP < 0.5 ? 1 : 0);
      return;
    }

    if (!wasDragging) return;

    const velocityP = (velocityY * 1000) / getDragRange();
    if (velocityY > 0.28) {
      snapSheetTo(1, 320, velocityP);
    } else if (velocityY < -0.28) {
      snapSheetTo(0, 320, velocityP);
    } else if (startP < 0.5) {
      snapSheetTo(currentP >= 0.25 ? 1 : 0, 320, velocityP);
    } else {
      snapSheetTo(currentP <= 0.75 ? 0 : 1, 320, velocityP);
    }
  };

  handle.addEventListener('pointerdown', onPointerDown);
  navbar.addEventListener('pointerdown', onPointerDown);
  window.addEventListener('pointermove', onPointerMove);
  window.addEventListener('pointerup', onPointerUp);
  window.addEventListener('pointercancel', onPointerUp);

  navbar.addEventListener(
    'click',
    (e) => {
      if (suppressClick) {
        e.preventDefault();
        e.stopPropagation();
        suppressClick = false;
      }
    },
    true
  );

  handle.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      snapSheetTo(currentP < 0.5 ? 1 : 0);
    }
  });

  window.addEventListener('resize', () => {
    cachedBtnRect = null;
    cachedImgRect = null;
    if (currentP < 1) {
      measureMorphTargets();
      applyProgress(currentP);
    }
  });
}
