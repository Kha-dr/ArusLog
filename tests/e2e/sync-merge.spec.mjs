import { test, expect } from '@playwright/test';

// Exercises the phone-side sync core inside the real worker (SQLite WASM): schema, long IDs,
// merge (newer edit wins), and the legacy short-ID guard. No Google Drive involved.
test('merge: no duplicates, newer edit wins, older copy cannot overwrite, legacy ids refused', async ({ page }) => {
  await page.goto('/#/onboarding');

  const result = await page.evaluate(async () => {
    const { db } = await import(`${location.origin}/js/db/client.js`);
    const rekening = await import(`${location.origin}/js/models/rekening.js`);
    const transaksi = await import(`${location.origin}/js/models/transaksi.js`);

    const out = {};
    out.version = (await db.queryOne('PRAGMA user_version')).user_version;

    const rek = await rekening.insertRekening({ nama: 'Dompet', aktif: 1 });
    await db.run(
      "INSERT INTO TRANSAKSI (id, updated_at, jenis_transaksi, barang, nominal, kuantitas, rekening_sumber, tanggal) VALUES (?, '2020-01-01 00:00:00', 'Pengeluaran', 'Nasi', 21000, 1, ?, '2026-12-05')",
      [9300000000100, rek.id]
    );
    out.idLength = String(rek.id).length;

    const base = await db.exportDb();
    out.mergeSame = await db.mergeDb(base);

    // A newer copy: one edit and one new row.
    await transaksi.updateTransaksi(9300000000100, { barang: 'Nasi Goreng' });
    await db.run(
      "INSERT INTO TRANSAKSI (id, updated_at, jenis_transaksi, barang, nominal, kuantitas, rekening_sumber, tanggal) VALUES (?, '2020-01-01 00:00:00', 'Pengeluaran', 'Es Teh', 5000, 1, ?, '2026-12-05')",
      [9300000000101, rek.id]
    );
    const newer = await db.exportDb();

    await db.importDb(base);
    out.mergeNewer = await db.mergeDb(newer);
    out.barang = (await db.queryOne('SELECT barang FROM TRANSAKSI WHERE id = ?', [9300000000100])).barang;
    out.mergeOlder = await db.mergeDb(base);
    out.count = (await db.queryOne('SELECT COUNT(*) AS n FROM TRANSAKSI')).n;

    // A legacy copy with a short AUTOINCREMENT id must be refused.
    await db.run("INSERT INTO WISHLIST (id, nama) VALUES (5, 'Lama')");
    const legacy = await db.exportDb();
    await db.run('DELETE FROM WISHLIST WHERE id = 5');
    try {
      await db.mergeDb(legacy);
      out.legacy = 'merged';
    } catch (err) {
      out.legacy = err.message;
    }
    return out;
  });

  expect(result.version).toBe(5);
  expect(result.idLength).toBe(13);
  expect(result.mergeSame).toEqual({ added: 0, updated: 0 });
  expect(result.mergeNewer).toEqual({ added: 1, updated: 1 });
  expect(result.barang).toBe('Nasi Goreng');
  expect(result.mergeOlder).toEqual({ added: 0, updated: 0 });
  expect(result.count).toBe(2);
  expect(result.legacy).toMatch(/ID lama/);
});
