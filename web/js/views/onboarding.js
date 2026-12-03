import * as recordView from './record.js';
import { closeSheet, openSheet, refreshSheetContent } from '../components/nav-sheet.js';

export const title = 'Selamat Datang';

let underlyingMounted = false;
let lastContainer = null;
let lastParams = null;

export async function mountUnderlyingRecord() {
  if (underlyingMounted || !lastContainer) return;
  underlyingMounted = true;
  await recordView.mount(lastContainer, lastParams || new URLSearchParams());
}

export async function mount(container, params) {
  underlyingMounted = false;
  lastContainer = container;
  lastParams = params;
  container.innerHTML = '';
  document.body.classList.add('onboard-initial');
  await refreshSheetContent();
  openSheet(false);
}

export function unmount() {
  document.body.classList.remove('onboard-initial');
  if (underlyingMounted && typeof recordView.unmount === 'function') {
    recordView.unmount();
  }
  underlyingMounted = false;
  lastContainer = null;
  lastParams = null;
  closeSheet(false);
}
