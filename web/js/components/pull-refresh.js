/**
 * Pull-to-refresh that syncs data instead of reloading the page.
 * The browser's own pull-to-reload is disabled via `overscroll-behavior-y: contain` (index.html).
 */
const TRIGGER_PX = 70;
const MAX_PULL_PX = 110;
const IGNORE_SELECTOR = '.modal, .swal2-container, #main-navbar, input, textarea, select, [contenteditable]';

/**
 * @param {{ onRefresh: () => Promise<void> }} options
 */
export function initPullToRefresh({ onRefresh }) {
  const indicator = document.createElement('div');
  indicator.className = 'ptr-indicator';
  indicator.setAttribute('role', 'status');
  indicator.setAttribute('aria-live', 'polite');
  indicator.innerHTML = '<i class="fas fa-arrow-down" aria-hidden="true"></i><span class="visually-hidden">Tarik untuk sinkronisasi</span>';
  document.body.appendChild(indicator);
  const icon = indicator.querySelector('i');

  let startY = null;
  let pull = 0;
  let busy = false;

  const setPull = (px) => {
    pull = px;
    indicator.style.transform = `translate(-50%, ${Math.min(px, MAX_PULL_PX) - 48}px)`;
    indicator.style.opacity = String(Math.min(px / TRIGGER_PX, 1));
    icon.style.transform = `rotate(${px >= TRIGGER_PX ? 180 : 0}deg)`;
  };

  const reset = () => {
    startY = null;
    indicator.classList.add('ptr-animate');
    setPull(0);
  };

  window.addEventListener(
    'touchstart',
    (e) => {
      if (busy || window.scrollY > 0 || e.touches.length !== 1 || e.target.closest?.(IGNORE_SELECTOR)) return;
      startY = e.touches[0].clientY;
      indicator.classList.remove('ptr-animate');
    },
    { passive: true }
  );

  window.addEventListener(
    'touchmove',
    (e) => {
      if (startY === null) return;
      const dy = e.touches[0].clientY - startY;
      if (dy <= 0 || window.scrollY > 0) {
        if (pull) setPull(0);
        return;
      }
      setPull(dy * 0.5); // resistance
    },
    { passive: true }
  );

  window.addEventListener('touchend', async () => {
    if (startY === null) return;
    if (pull < TRIGGER_PX) {
      reset();
      return;
    }
    startY = null;
    busy = true;
    indicator.classList.add('ptr-animate');
    setPull(TRIGGER_PX);
    icon.className = 'fas fa-rotate fa-spin';
    try {
      await onRefresh();
    } finally {
      icon.className = 'fas fa-arrow-down';
      busy = false;
      reset();
    }
  });
}
