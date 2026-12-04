import { test, expect } from '@playwright/test';

test.describe('ArusLog Web PWA E2E', () => {
  test('onboarding, rekening, transaksi, wishlist, analisis, setting, date picker & dark mode', async ({ page }) => {
    const pageErrors = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    // Bypass native OS SaveFilePicker in headless Chromium so "Mulai Baru" completes in-browser
    await page.addInitScript(() => {
      try {
        delete window.showSaveFilePicker;
      } catch {
        window.showSaveFilePicker = undefined;
      }
    });

    await page.goto('/');

    // 1. Onboarding -> Simpan di Browser (auto-collapses to #/record)
    const startBtn = page.locator('#btn-onboard-new');
    await expect(startBtn).toBeVisible();
    await startBtn.click();

    await expect(page).toHaveURL(/#\/record/, { timeout: 15000 });

    // 2. Rekening: create account
    await page.goto('/#/rekening');
    await page.locator('#btn-add-rekening').click();
    const rekDialog = page.locator('#rekening-dialog');
    await expect(rekDialog).toBeVisible();
    await rekDialog.locator('#rek-nama').fill('BCA E2E');
    await rekDialog.locator('#btn-submit-rekening').click();
    await expect(page.locator('#FormatTable')).toContainText('BCA E2E');

    // 3. Record: add Pengeluaran transaction
    await page.goto('/#/record');
    const recordForm = page.locator('#form');
    await expect(recordForm).toBeVisible();
    await page.locator('#jenis_transaksi').selectOption('Pengeluaran', { force: true });
    await page.locator('#jenis_transaksi').dispatchEvent('change');
    await expect(page.locator('#rekening_sumber')).toBeEnabled();
    await page.locator('#rekening_sumber').selectOption({ index: 1 }, { force: true });
    await page.locator('#rekening_sumber').dispatchEvent('change');
    await recordForm.locator('input[name="barang"]').fill('Kopi E2E');
    await recordForm.locator('#nominal').fill('25000');
    await recordForm.locator('[type="submit"]').click();

    // 4. Dashboard (#/transactions): verify transaction, summary, date picker & presets
    await expect(page).toHaveURL(/#\/transactions/);
    await expect(page.locator('#FormatTable')).toContainText('Kopi E2E');
    await expect(page.locator('#text-pengeluaran')).toContainText('25.000');

    // Verify both startDate and endDate inputs are populated on initial load
    const startInput = page.locator('#startDate');
    const endInput = page.locator('#endDate');
    await expect(startInput).not.toHaveValue('');
    await expect(endInput).not.toHaveValue('');

    // Verify date picker preset splits start & end inputs cleanly
    await startInput.click();
    const lastMonthChip = page.locator('.flatpickr-calendar.open .fp-preset-chip', { hasText: 'Bulan Lalu' });
    await expect(lastMonthChip).toBeVisible();
    await lastMonthChip.click();
    const startVal = await startInput.inputValue();
    const endVal = await endInput.inputValue();
    expect(startVal).not.toContain(' to ');
    expect(endVal).not.toBe('');

    // Switch back to Bulan Ini so Analisis (same-tab sessionStorage range) sees today's transaction
    await startInput.click();
    const thisMonthChip = page.locator('.flatpickr-calendar.open .fp-preset-chip', { hasText: 'Bulan Ini' });
    await thisMonthChip.click();

    // Verify minimal Wishlist | Analisis quick links exist
    await expect(page.locator('a[href="#/wishlist"]').first()).toBeVisible();
    await expect(page.locator('a[href="#/analisis"]').first()).toBeVisible();

    // 5. Wishlist: add item
    await page.goto('/#/wishlist');
    await page.locator('#btn-add-wishlist').click();
    const wishDialog = page.locator('#wishlist-dialog');
    await expect(wishDialog).toBeVisible();
    await wishDialog.locator('#wish-nama').fill('Keyboard E2E');
    await wishDialog.locator('#wish-harga').fill('500000');
    await wishDialog.locator('#form [type="submit"]').click();
    await expect(page.locator('#wishlist-count')).toContainText('1 item');
    await expect(page.locator('#wishlist-list')).toContainText('Keyboard E2E');

    // 6. Analisis: verify KPI & date range render
    await page.goto('/#/analisis');
    await expect(page.locator('#analisis-start-date')).not.toHaveValue('');
    await expect(page.locator('#analisis-end-date')).not.toHaveValue('');
    await expect(page.locator('#analisis-total-keluar')).toContainText('25.000');

    // 7. Setting: verify route, sections, and dark mode toggle
    await page.goto('/#/setting');
    await expect(page.locator('h1')).toContainText('Pengaturan');
    await expect(page.locator('#btn-drive-signin')).toBeVisible();
    await expect(page.locator('#btn-copy-ai-prompt')).toBeVisible();
    await expect(page.locator('#btn-download-sqlite')).toBeVisible();
    await page.locator('.db-details summary').click();
    await expect(page.locator('#btn-drive-compact')).toBeVisible();

    await page.locator('button[aria-label="Menu"]').click();
    await page.locator('#btn-theme-toggle').click();
    await expect(page.locator('html')).toHaveAttribute('data-bs-theme', 'dark');

    expect(pageErrors).toEqual([]);
  });
});
