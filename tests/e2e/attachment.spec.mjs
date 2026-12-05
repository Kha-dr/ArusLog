import { test, expect } from '@playwright/test';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);
const file = { name: 'struk.png', mimeType: 'image/png', buffer: PNG };

async function insertTx(page, id, attachment) {
  await page.evaluate(
    async ([id, attachment]) => {
      const { db } = await import(`${location.origin}/js/db/client.js`);
      await db.run(
        "INSERT INTO TRANSAKSI (id, jenis_transaksi, barang, nominal, kuantitas, tanggal, attachment) VALUES (?, 'Pengeluaran', 'Laptop', 1000, 1, '2026-12-05', ?)",
        [id, attachment]
      );
    },
    [id, attachment]
  );
}

const attachmentOf = (page, id) =>
  page.evaluate(async (id) => {
    const { db } = await import(`${location.origin}/js/db/client.js`);
    return (await db.queryOne('SELECT attachment FROM TRANSAKSI WHERE id = ?', [id])).attachment;
  }, id);

test('upload page: uploads for a waiting row, then warns that files already exist', async ({ page }) => {
  await page.goto('/#/onboarding');
  await page.locator('#btn-onboard-new').click(); // browser storage, leaves onboarding
  await page.waitForURL(/#\/record/);
  await insertTx(page, 9300000000500, 'uploading');

  await page.goto('/#/attachment?id=9300000000500');
  await expect(page.getByText('Pilih & Unggah File')).toBeVisible();
  await page.locator('#attachment').setInputFiles(file);
  await expect(page.getByText('Upload Berhasil!')).toBeVisible();
  expect(await attachmentOf(page, 9300000000500)).toMatch(/struk/);

  await page.goto('/#/transactions');
  await page.goto('/#/attachment?id=9300000000500');
  await expect(page.getByText(/Lampiran sudah diunggah \(1 file\)/)).toBeVisible();
  await expect(page.getByText('Tambah lagi')).toBeVisible();

  await page.goto('/#/attachment?id=9300000000999');
  await expect(page.getByText(/belum ada di perangkat ini|tidak ditemukan/)).toBeVisible();
});

test('in-app card: tap Unggah attaches the file to the row', async ({ page }) => {
  await page.goto('/#/onboarding');
  await insertTx(page, 9300000000600, 'uploading');
  await page.evaluate(async () => {
    const { showUploadPrompt } = await import(`${location.origin}/js/components/attach-upload.js`);
    showUploadPrompt([{ id: 9300000000600, barang: 'Laptop' }]);
  });
  await expect(page.locator('#attach-prompt')).toContainText('Perlu struk');
  await page.locator('#attach-in-9300000000600').setInputFiles(file);
  await expect(page.locator('#attach-prompt')).toHaveCount(0);
  expect(await attachmentOf(page, 9300000000600)).toMatch(/struk/);
});
