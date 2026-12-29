import { type Database, type SqlValue } from 'sql.js';
import { type DeltaBindValue, type DeltaOp } from '../gdrive.js';
import {
  formatDBDate,
  newRecordId,
  nowStamp,
  queryAll,
  runStmt,
  type McpToolDefinition,
  type MutatingToolOutcome
} from './sqlite.js';

const MAX_BATCH_UPDATE = 15;

const TRANSAKSI_INSERT_COLUMNS = [
  'jenis_transaksi',
  'harta',
  'barang',
  'rekening_sumber',
  'rekening_masuk',
  'nominal',
  'nominal_asing',
  'kuantitas',
  'penyusutan_bunga',
  'rutin',
  'kelompok',
  'tanggal',
  'relasi_transaksi',
  'attachment',
  'keterangan',
  'review',
  'created_at'
] as const;

const TRANSAKSI_UPDATE_COLUMNS = [
  'jenis_transaksi',
  'harta',
  'barang',
  'rekening_sumber',
  'rekening_masuk',
  'nominal',
  'nominal_asing',
  'kuantitas',
  'penyusutan_bunga',
  'rutin',
  'kelompok',
  'tanggal',
  'relasi_transaksi',
  'attachment',
  'keterangan',
  'review'
] as const;

const BOOLEAN_COLUMNS = new Set(['harta', 'rutin']);

function normalizeColumnValue(col: string, value: unknown): DeltaBindValue {
  if (BOOLEAN_COLUMNS.has(col)) {
    return value ? 1 : 0;
  }
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value === 'boolean') {
    return value ? 1 : 0;
  }
  if (typeof value === 'number' || typeof value === 'string') {
    return value;
  }
  return String(value);
}

function normalizeJenisTransaksi(jenis: unknown): string {
  if (jenis === 'Operasi') return 'Pindah Buku';
  return typeof jenis === 'string' ? jenis : '';
}

function normalizeBatchItem(rawItem: Record<string, unknown>, index: number): Record<string, unknown> {
  if (!rawItem || typeof rawItem !== 'object') {
    throw new Error(`Item pada indeks ${index} tidak valid.`);
  }
  const jenis = normalizeJenisTransaksi(rawItem.jenis_transaksi);
  if (!jenis || !rawItem.barang || rawItem.nominal === undefined || rawItem.nominal === null) {
    throw new Error(`Item pada indeks ${index} wajib memiliki jenis_transaksi, barang, dan nominal.`);
  }

  let relasi: string | number | null = (rawItem.relasi_transaksi as string | number | null | undefined) ?? null;
  if (typeof relasi === 'string') {
    const trimmed = relasi.trim();
    if (trimmed === '') {
      relasi = null;
    } else if (/^@\d+$/.test(trimmed)) {
      relasi = `#${trimmed.slice(1)}`;
    } else if (/^\d+$/.test(trimmed)) {
      relasi = Number.parseInt(trimmed, 10);
    } else {
      relasi = trimmed;
    }
  }

  const kelompok =
    rawItem.kelompok !== undefined && rawItem.kelompok !== null && String(rawItem.kelompok).trim() !== ''
      ? String(rawItem.kelompok).trim()
      : null;

  return {
    jenis_transaksi: jenis,
    harta: Boolean(rawItem.harta),
    barang: String(rawItem.barang),
    rekening_sumber: rawItem.rekening_sumber ?? null,
    rekening_masuk: rawItem.rekening_masuk ?? null,
    nominal: Number(rawItem.nominal),
    nominal_asing:
      rawItem.nominal_asing !== undefined && rawItem.nominal_asing !== null
        ? Number(rawItem.nominal_asing)
        : 0,
    kuantitas:
      rawItem.kuantitas !== undefined && rawItem.kuantitas !== null ? Number(rawItem.kuantitas) : 1,
    penyusutan_bunga:
      rawItem.penyusutan_bunga !== undefined && rawItem.penyusutan_bunga !== null
        ? Number(rawItem.penyusutan_bunga)
        : 0,
    rutin: kelompok === null ? false : Boolean(rawItem.rutin),
    kelompok,
    tanggal: rawItem.tanggal ? String(rawItem.tanggal) : formatDBDate(new Date()),
    relasi_transaksi: relasi,
    attachment: rawItem.attachment ? 'uploading' : null,
    keterangan: rawItem.keterangan ?? null
  };
}

function buildTransaksiInsertStatement(data: Record<string, unknown>): {
  sql: string;
  bind: DeltaBindValue[];
  cols: string[];
} {
  const cols: string[] = ['id', 'updated_at'];
  const placeholders: string[] = ['?', '?'];
  const bind: DeltaBindValue[] = [newRecordId(), nowStamp()];

  for (const col of TRANSAKSI_INSERT_COLUMNS) {
    if (Object.hasOwn(data, col) && data[col] !== undefined) {
      cols.push(col);
      placeholders.push('?');
      bind.push(normalizeColumnValue(col, data[col]));
    }
  }

  if (cols.length === 2) {
    throw new Error('No valid columns provided for TRANSAKSI insert.');
  }

  return {
    sql: `INSERT INTO TRANSAKSI (${cols.join(', ')}) VALUES (${placeholders.join(', ')})`,
    bind,
    cols
  };
}

export function executeCatatTransaksi(db: Database, params: Record<string, unknown>): MutatingToolOutcome {
  const rawItems = Array.isArray(params.data)
    ? params.data
    : params.jenis_transaksi && params.barang
      ? [params]
      : [];

  if (rawItems.length === 0) {
    return {
      result: { success: false, error: 'Parameter data harus berupa array transaksi yang tidak kosong.' },
      ops: []
    };
  }

  const autoRelate = Boolean(params.autoRelate);
  const normalizedItems = rawItems.map((item, idx) =>
    normalizeBatchItem(item as Record<string, unknown>, idx)
  );

  const ops: DeltaOp[] = normalizedItems.map((rawItem, i) => {
    const item = { ...rawItem };
    const rawRel = item.relasi_transaksi;
    let relasiRefIndex: number | null = null;

    if (typeof rawRel === 'string' && /^#\d+$/.test(rawRel.trim())) {
      const refNum = Number.parseInt(rawRel.trim().slice(1), 10);
      const refIdx = refNum - 1;
      if (refIdx < 0 || refIdx >= i) {
        throw new Error(`Invalid relative reference "${rawRel}" at batch index ${i}.`);
      }
      relasiRefIndex = refIdx;
      item.relasi_transaksi = null;
    } else if (autoRelate && i > 0 && (rawRel === undefined || rawRel === null || rawRel === '')) {
      relasiRefIndex = 0;
      item.relasi_transaksi = null;
    }

    const { sql, bind, cols } = buildTransaksiInsertStatement(item);
    const relasiParamIndex = relasiRefIndex !== null ? cols.indexOf('relasi_transaksi') : -1;
    const op: DeltaOp = { sql, bind };
    if (relasiRefIndex !== null && relasiParamIndex >= 0) {
      op.relasiRefIndex = relasiRefIndex;
      op.relasiParamIndex = relasiParamIndex;
    }
    return op;
  });

  const results: Array<{ id: number; changes: number }> = [];
  db.run('BEGIN IMMEDIATE');
  try {
    for (const op of ops) {
      const bind: SqlValue[] = [...op.bind];
      if (
        Number.isInteger(op.relasiRefIndex) &&
        Number.isInteger(op.relasiParamIndex) &&
        (op.relasiParamIndex as number) >= 0
      ) {
        bind[op.relasiParamIndex as number] = results[op.relasiRefIndex as number].id;
      }
      const res = runStmt(db, op.sql, bind);
      results.push({ id: res.lastInsertRowid, changes: res.changes });
    }
    db.run('COMMIT');
  } catch (err) {
    try {
      db.run('ROLLBACK');
    } catch {
      // Ignore rollback errors
    }
    throw err;
  }

  return {
    result: {
      success: true,
      count: results.length,
      ids: results.map((r) => r.id),
      data: results
    },
    ops
  };
}

export function executeGetTransaksi(db: Database, params: Record<string, unknown>): unknown {
  const search =
    params.search !== undefined && params.search !== null && String(params.search).trim() !== ''
      ? String(params.search).trim()
      : null;
  let startDate = typeof params.startDate === 'string' && params.startDate ? params.startDate : null;
  let endDate = typeof params.endDate === 'string' && params.endDate ? params.endDate : null;
  const jenis_transaksi =
    typeof params.jenis_transaksi === 'string' && params.jenis_transaksi
      ? params.jenis_transaksi
      : null;
  const kelompok = typeof params.kelompok === 'string' && params.kelompok ? params.kelompok : null;
  const rekening =
    params.rekening !== undefined && params.rekening !== null && params.rekening !== ''
      ? Number(params.rekening)
      : null;
  const limit = params.limit !== undefined && params.limit !== null ? Number(params.limit) : 100;

  if (
    search === null &&
    startDate === null &&
    endDate === null &&
    jenis_transaksi === null &&
    kelompok === null &&
    rekening === null
  ) {
    const now = new Date();
    const firstOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
    startDate = formatDBDate(firstOfMonth);
    endDate = formatDBDate(now);
  }

  const where: string[] = [];
  const bind: SqlValue[] = [];

  if (search !== null) {
    const terms = search.toLowerCase().split(/\s+/).filter(Boolean);
    for (const term of terms) {
      const like = `%${term}%`;
      where.push(
        `(printf('%04d', t.id) LIKE ? OR LOWER(t.barang) LIKE ? OR LOWER(t.kelompok) LIKE ?
          OR LOWER(t.keterangan) LIKE ? OR LOWER(t.review) LIKE ? OR LOWER(rs.nama) LIKE ? OR LOWER(rm.nama) LIKE ?)`
      );
      bind.push(like, like, like, like, like, like, like);
    }
  }

  if (startDate !== null) {
    where.push('t.tanggal >= ?');
    bind.push(startDate);
  }
  if (endDate !== null) {
    where.push('t.tanggal <= ?');
    bind.push(endDate);
  }
  if (jenis_transaksi !== null) {
    where.push('t.jenis_transaksi = ?');
    bind.push(jenis_transaksi);
  }
  if (kelompok !== null) {
    where.push('LOWER(t.kelompok) = ?');
    bind.push(kelompok.toLowerCase());
  }
  if (rekening !== null && !Number.isNaN(rekening)) {
    where.push('(t.rekening_sumber = ? OR t.rekening_masuk = ?)');
    bind.push(rekening, rekening);
  }

  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const safeLimit = Math.max(1, Math.min(Number.isNaN(limit) ? 100 : Math.trunc(limit), 500));
  bind.push(safeLimit);

  const rows = queryAll(
    db,
    `SELECT
      t.*,
      rs.nama AS nama_rekening_sumber,
      rm.nama AS nama_rekening_masuk,
      rs.jenis_uang AS jenis_budget_sumber,
      rm.jenis_uang AS jenis_budget_masuk
    FROM TRANSAKSI t
    LEFT JOIN REKENING rs ON t.rekening_sumber = rs.id
    LEFT JOIN REKENING rm ON t.rekening_masuk = rm.id
    ${whereSql}
    ORDER BY t.tanggal DESC, t.id DESC
    LIMIT ?`,
    bind
  );

  const data = rows.map((row) => ({
    ...row,
    harta: Boolean(row.harta),
    rutin: Boolean(row.rutin)
  }));

  return {
    count: data.length,
    data
  };
}

export function executeUpdateTransaksi(db: Database, params: Record<string, unknown>): MutatingToolOutcome {
  const rawItems = Array.isArray(params.data)
    ? params.data
    : params.id !== undefined
      ? [params]
      : [];

  if (rawItems.length === 0) {
    return {
      result: { success: false, error: 'Parameter data harus berisi minimal 1 objek dengan field id.' },
      ops: []
    };
  }

  const itemsToProcess = rawItems.slice(0, MAX_BATCH_UPDATE);
  const results: Array<{ id: number | string; changes: number }> = [];
  const ops: DeltaOp[] = [];

  db.run('BEGIN IMMEDIATE');
  try {
    for (const rawItem of itemsToProcess) {
      const item = rawItem as Record<string, unknown>;
      if (!item || item.id === undefined || item.id === null || item.id === '') {
        throw new Error('Setiap item update_transaksi wajib menyertakan field "id".');
      }
      const { id, ...partialFields } = item;
      if (Object.hasOwn(partialFields, 'jenis_transaksi')) {
        partialFields.jenis_transaksi = normalizeJenisTransaksi(partialFields.jenis_transaksi);
      }

      const assignments: string[] = [];
      const bind: DeltaBindValue[] = [];
      // attachment is a flag here: true = waiting for a (new) file; false = leave it as is.
      if (partialFields.attachment === true) partialFields.attachment = 'uploading';
      else if (partialFields.attachment === false) delete partialFields.attachment;
      for (const col of TRANSAKSI_UPDATE_COLUMNS) {
        if (Object.hasOwn(partialFields, col) && partialFields[col] !== undefined) {
          assignments.push(`${col} = ?`);
          bind.push(normalizeColumnValue(col, partialFields[col]));
        }
      }

      if (assignments.length === 0) {
        results.push({ id: id as number | string, changes: 0 });
        continue;
      }

      assignments.push('updated_at = ?');
      bind.push(nowStamp());
      bind.push(normalizeColumnValue('id', id));
      const sql = `UPDATE TRANSAKSI SET ${assignments.join(', ')} WHERE id = ?`;
      const res = runStmt(db, sql, bind);
      ops.push({ sql, bind });
      results.push({ id: id as number | string, changes: res.changes });
    }
    db.run('COMMIT');
  } catch (err) {
    try {
      db.run('ROLLBACK');
    } catch {
      // Ignore rollback errors
    }
    throw err;
  }

  return {
    result: {
      success: true,
      updated: results.length,
      data: results
    },
    ops
  };
}

export function attachmentUploadUrl(appUrl: string, id: unknown): string {
  return `${appUrl.replace(/\/+$/, '')}/#/attachment?id=${encodeURIComponent(String(id))}`;
}

/**
 * Rows still waiting for a receipt (attachment = 'uploading') get a link to the app's upload
 * page: catat/update results gain `uploads`, get_transaksi rows gain `upload_url`.
 */
export function addUploadLinks(db: Database, toolName: string, result: unknown, appUrl: string): void {
  if (!appUrl || !result || typeof result !== 'object') return;
  const res = result as { ids?: unknown[]; data?: Array<Record<string, unknown>>; uploads?: unknown };
  if (toolName === 'get_transaksi') {
    for (const row of res.data || []) {
      if (row.attachment === 'uploading') row.upload_url = attachmentUploadUrl(appUrl, row.id);
    }
    return;
  }
  if (toolName !== 'catat_transaksi' && toolName !== 'update_transaksi') return;
  const ids = (res.ids || (res.data || []).map((r) => r.id)).map(Number).filter(Number.isFinite);
  if (ids.length === 0) return;
  const rows = queryAll(
    db,
    `SELECT id, barang FROM TRANSAKSI WHERE attachment = 'uploading' AND id IN (${ids.map(() => '?').join(',')})`,
    ids
  );
  if (rows.length > 0) {
    res.uploads = rows.map((r) => ({ id: r.id, barang: r.barang, upload_url: attachmentUploadUrl(appUrl, r.id) }));
  }
}

export function executeGetKelompok(db: Database): unknown {
  const rows = queryAll(
    db,
    `SELECT kelompok, COUNT(1) AS count, rutin FROM TRANSAKSI
    WHERE rutin = 1
      OR (rutin = 0 AND tanggal >= date('now', '-30 days'))
    GROUP BY kelompok, rutin
    ORDER BY count DESC`
  );

  return {
    data: rows.map((r) => ({
      kelompok: r.kelompok,
      rutin: Boolean(r.rutin),
      count: Number(r.count)
    }))
  };
}

export const TRANSAKSI_TOOLS: McpToolDefinition[] = [
  {
    name: 'catat_transaksi',
    description: `Mencatat transaksi keuangan baru (Pemasukan, Pengeluaran, atau Pindah Buku) ke sistem ArusLog.

⚠️ RESTRICTION & MANDATORY WORKFLOW (WAJIB DIBACA & DIIKUTI):
1. WAJIB MEMAHAMI SYSTEM PROMPT: AI wajib selalu mengetahui dan mengikuti panduan lengkap dari resource system_prompt (aruslog://system_prompt).
2. DILARANG EKSEKUSI LANGSUNG: DILARANG memanggil tool ini pada giliran pertama saat user baru memberikan rincian/struk belanja atau sebelum konfirmasi user.
3. TAHAPAN WAJIB SEBELUM EKSEKUSI:
  a. Panggil "get_rekening" & "get_kelompok" secara fresh pada setiap turn (DILARANG pakai ID dari ingatan/turn sebelumnya).
  b. Susun data transaksi dan TAMPILKAN FORMAT REKAP ke user dalam markdown code block.
  c. TUNGGU KONFIRMASI EKSPLISIT dari user (misal: "oke", "ya", "gas", "simpan", dsb.) atau koreksi dari user. DILARANG bertanya sebelum menampilkan rekap.
  d. REKAP KUMULATIF (WAJIB APPEND): Jika sudah ada rekap yang BELUM dikonfirmasi dan user menambah transaksi baru atau mengubah item sebelum konfirmasi: WAJIB gabungkan/append ke rekap yang sudah ada dan tampilkan SATU tabel rekap lengkap berurutan (#1, #2, #3...). DILARANG memecah menjadi dua tabel rekap terpisah sebelum catat_transaksi dieksekusi.
  e. Baru panggil tool "catat_transaksi" ini SETELAH user memberikan konfirmasi persetujuan.

FORMAT REKAP (SEBELUM EXECUTION) YANG WAJIB DITAMPILKAN KE USER:
Tampilkan rekap dalam markdown code block (\`\`\`markdown ... \`\`\`) dengan template berikut:
\`\`\`markdown
| # | Barang            | Jenis       | Nominal | Qty | Rekening                          | Kelompok  | Rutin | Tanggal    | Keterangan                                  | Relate | Attachment |
|---|-------------------|-------------|---------|-----|-----------------------------------|-----------|-------|------------|---------------------------------------------|--------|------------|
| 1 | Burger            | Pengeluaran | 79.500  | 1   | ▲ Gopay (ID: 9)                   | Konsumsi  | X     | 2026-10-18 | Hugos by SPOONIFY Cideng (ID: F-3396314512) | -      | -          |
| 2 | [$] Mini Gold 1g  | Pengeluaran | 1.300K  | 1   | ▲ Bri Tampung (1)                 | Emas      | X     | 2026-10-19 | Antam Fine Gold                             | -      | -          |
| 3 | Topup             | Pindah Buku | 100.000 | 1   | ▲ Bri Tampung (1) ▼ ShopeePay (8) | Topup     | ✓     | 2026-10-19 | Topup ShopeePay                             | -      | -          |
- Auto-Relate: [✓/x]
\`\`\`
Aturan Tampilan Kolom Rekap:
- Barang:
  - Tambahkan prefix "[$]" jika harta: true.
  - Generalisasikan nama barang tetapi tetap terdiversifikasi & teridentifikasi (misal: "Nasi Padang", "Ayam Geprek", "Mouse Wireless", bukan terlalu abstrak seperti "Makanan"/"Makan siang", dan bukan berbelit merek/SKU). Detail lengkap masukkan ke Keterangan.
- Rekening:
  - Gunakan simbol "▲" untuk Pengeluaran (rekening sumber).
  - Gunakan simbol "▼" untuk Pemasukan (rekening tujuan).
  - Untuk Pindah Buku: tampilkan kedua rekening: "▲ [Sumber] (ID: X) ▼ [Tujuan] (ID: Y)".
- Rutin: Gunakan "✓" untuk true dan "X" untuk false.
- Relate & Attachment: Kolom opsional (dapat dihapus jika tidak digunakan).
- Tuliskan catatan asumsi singkat di bawah code block jika ada (misal: prorata diskon atau default account).

ATURAN BISNIS PENTING DARI SYSTEM PROMPT (aruslog://system_prompt):
1. DEFAULT REKENING (jika user tidak menyebutkan secara eksplisit; pakai contoh di bawah jika ada di get_rekening(), jika tidak pilih rekening e-wallet/tunai/bank/harta yang paling sesuai dari hasil get_rekening()):
  - Makanan / minimarket / kantin / obat → ShopeePay
  - Ojek / GoFood / Gojek → GoPay
  - Tunai / pasar / warung tanpa QRIS → Dompet
  - Topup / kos / transfer / tiket → BRI Tampung
  - QRIS ShopeePay pada struk → ShopeePay
  - Pembelian aset → Harta Benda (atau rekening dengan harta=true)
2. STRUK BELANJA & RELASI INTRA-BATCH:
  - Pecah per item dalam array "data", JANGAN digabung menjadi satu total.
  - Struk belanja tunggal: Cukup gunakan autoRelate: true (semua item otomatis dihubungkan ke baris #1).
  - Multi-struk atau multi-pasangan aset dalam 1 batch: Gunakan penanda nomor baris string pada "relasi_transaksi" (contoh: "#1", "#3") untuk mengaitkan item ke baris induknya masing-masing.
  - Transaksi lama di DB: Isi "relasi_transaksi" dengan integer ID database dari hasil get_transaksi (pakai parameter search).
3. ATURAN HARTA (ASET):
  - Pembelian: Baris pertama Pengeluaran (rekening uang, harta=false) + Baris kedua Pemasukan (rekening Harta, harta=true, penyusutan_bunga default 48 bulan jika tidak ditentukan, relasi_transaksi="#1" atau merujuk nomor baris pengeluaran terkait).
  - Penjualan: Pengeluaran (rekening Harta, harta=true) + Pemasukan (rekening uang).
  - DILARANG: harta=true pada Pengeluaran rekening uang biasa. DILARANG: Pindah Buku untuk Harta.
4. ATURAN ATTACHMENT:
  - Jika hasil tool berisi "uploads", tampilkan setiap upload_url sebagai link agar user mengunggah struknya.
  - FALSE (default / x): Pengeluaran rutin/kecil (makanan, ojek, topup, belanja harian).
  - TRUE (✓): Barang eksklusif/bernilai signifikan (gadget, elektronik, furniture, aset mahal, faktur/nota resmi) untuk bukti/garansi.
5. NOMINAL & DISKON:
  - Nominal adalah harga PER UNIT (kuantitas dikalikan otomatis oleh sistem).
  - Diskon total di akhir struk: bagi PRORATA ke setiap item secara proporsional.
  - Diskon per item: catat harga NETTO.
  - Cashback: JANGAN dicatat (abaikan). Tips: Gabungkan ke nominal transaksi utama.
  - Biaya admin transaksi/layanan/transfer/topup:
    * Pada Pengeluaran: GABUNGKAN ke nominal transaksi utama (JANGAN dipisah barisnya dan JANGAN gunakan kelompok "Admin Rekening" — kelompok itu khusus biaya admin bulanan rekening bank). Untuk struk multi-item (terutama jika ada diskon + biaya admin/layanan sekaligus), bagi penyesuaian bersih (\`- diskon + biaya admin/layanan\`) secara PRORATA ke semua item memakai desimal eksak: \`item_final_total = item_subtotal × (grand_total_paid / sum_of_item_subtotals)\`, lalu \`nominal = item_final_total / qty\`.
    * Pada Pindah Buku (transfer/topup/tarik tunai): PISAHKAN ke baris Pengeluaran dari rekening_sumber dengan relasi_transaksi ke baris Pindah Buku (misal "#1") agar saldo rekening penerima tidak ikut bertambah. Kelompok baris biaya admin mengikuti kelompok baris Pindah Buku induknya (misal Pindah Buku "Topup" → biaya admin juga kelompok "Topup", bukan "Admin Rekening").
6. RUTIN vs NON-RUTIN (Urutan prioritas strictly):
  1. Kelompok bernilai NULL (belanja barang tidak biasa / insidentil) → FALSE (wajib: pengeluaran rutin harus memiliki kelompok; tanpa kelompok berarti non-rutin).
  2. Event / Perjadin / Mudik → FALSE (selalu).
  3. Tagihan bulanan tetap & langganan berkala (Kos, Listrik, Admin Rekening, paket data, Gojek Plus, Bilibili, game monthly card, Spotify, Netflix) → TRUE (walau dibayar hari Minggu).
  4. Hiburan sekali beli / one-time entertainment (tiket bioskop, wisata, topup game non-langganan), pembelian aset/gadget/furnitur, atau GoFood/delivery spontan → FALSE.
  5. Transaksi hari Minggu → FALSE.
  6. Kelompok harian (Konsumsi, Transportasi, Sedekah, Topup) Senin–Sabtu → TRUE.
  7. Cek sinyal dominan get_kelompok() & Memory AI: Ikuti histori dominan. Namun, AI dapat menilai berdasarkan memory/riwayat interaksi: jika suatu aktivitas sebelumnya sering tercatat false tetapi riwayat memory menunjukkan aktivitas tersebut kini sudah sering berulang, AI dapat berinisiatif mengajukannya sebagai TRUE pada tabel rekap untuk dikonfirmasi user.
  8. Ragu / ambigu → FALSE.
7. KARTU KREDIT & PINJAMAN / CICILAN (rekening biasa harta=false, saldo negatif = hutang):
  - Belanja Kartu Kredit: Pengeluaran dari rekening CC (saldo CC jadi negatif, beban tercatat di tanggal beli).
  - Bayar Tagihan CC: Pindah Buku dari Bank → CC (JANGAN dicatat sebagai Pengeluaran agar tidak double-counting). Biaya tahunan/bunga/admin CC → Pengeluaran dari rekening CC.
  - Pencairan Pinjaman Tunai: Pindah Buku dari rekening Pinjaman → Bank (bukan Pemasukan).
  - Beli Aset dengan Cicilan: Pengeluaran dari rekening Cicilan (harta=false) + Pemasukan ke Harta Benda (harta=true, relasi_transaksi="#1").
  - Bayar Cicilan Bulanan: Pisahkan menjadi 2 baris berelasi — Pindah Buku Bank → Pinjaman untuk pokok, dan Pengeluaran dari Bank untuk bunga/biaya admin (relasi_transaksi mengarah ke baris pokok).`,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false
    },
    inputSchema: {
      type: 'object',
      properties: {
        data: {
          type: 'array',
          description:
            'Daftar transaksi yang akan dicatat. Berupa array of objects berisi detail transaksi. WAJIB pastikan user sudah melihat rekap dan memberikan konfirmasi sebelum mengeksekusi tool ini.',
          items: {
            type: 'object',
            properties: {
              jenis_transaksi: {
                type: 'string',
                enum: ['Pengeluaran', 'Pemasukan', 'Pindah Buku'],
                description: 'Tipe transaksi'
              },
              harta: {
                type: 'boolean',
                description:
                  'Set TRUE jika rekening yang digunakan adalah rekening Harta (baik Pemasukan maupun Pengeluaran). DILARANG set TRUE pada Pengeluaran dari rekening uang biasa.'
              },
              barang: {
                type: 'string',
                description:
                  'Nama barang atau deskripsi singkat. Harus digeneralisasikan tetapi tetap terdiversifikasi dan dapat dibedakan (contoh: "Nasi Padang", "Ayam Geprek", "Kopi Susu", "Mouse Wireless" — JANGAN terlalu abstrak seperti "Makan siang" / "Makanan" / "Barang", dan JANGAN terlalu spesifik seperti menyertakan nama warung/gramasi/SKU). Gunakan field Keterangan untuk detail merek/toko/SKU lengkap.'
              },
              rekening_sumber: {
                anyOf: [{ type: 'integer' }, { type: 'null' }],
                description: `ID Rekening asal. WAJIB ambil dari hasil pemanggilan get_rekening PALING BARU (turn ini) — JANGAN pernah pakai ID dari ingatan/percakapan sebelumnya. (Wajib jika Pengeluaran/Pindah Buku)
ATURAN PINDAH BUKU:
1. Tidak boleh sama dengan rekening_masuk.
2. Dilarang menggunakan rekening tipe HARTA (Aset).
3. Jika rekening asal adalah mata uang ASING (Emas/USD), maka rekening tujuan HARUS memiliki jenis mata uang asing yang sama.`
              },
              rekening_masuk: {
                anyOf: [{ type: 'integer' }, { type: 'null' }],
                description: `ID Rekening tujuan. WAJIB ambil dari hasil pemanggilan get_rekening PALING BARU (turn ini) — JANGAN pernah pakai ID dari ingatan/percakapan sebelumnya. (Wajib jika Pemasukan/Pindah Buku)
ATURAN PINDAH BUKU:
1. Tidak boleh sama dengan rekening_sumber.
2. Dilarang menggunakan rekening tipe HARTA (Aset).
3. Jika rekening tujuan adalah mata uang ASING (Emas/USD), maka rekening sumber HARUS memiliki jenis mata uang asing yang sama.`
              },
              nominal: {
                type: 'number',
                description:
                  'Jumlah Per Kuantitas dalam Rupiah (mendukung angka desimal tanpa batas digit, misal 12500.5). Untuk selisih kurs: isi selisih nilainya di sini, set nominal_asing = 0.'
              },
              nominal_asing: {
                anyOf: [{ type: 'number' }, { type: 'null' }],
                description:
                  'Wajib diisi jika rekening menggunakan mata uang asing (Emas/USD). Masukkan nilai dalam satuan aslinya (misal: 0.1 untuk emas gram, bukan nilai rupiahnya).'
              },
              kuantitas: {
                type: 'number',
                default: 1,
                description: 'Jumlah unit (default: 1).'
              },
              penyusutan_bunga: {
                type: 'number',
                default: 0,
                description:
                  'Nominal Penyusutan / Bunga buku per bulan dalam Rupiah. Hanya diisi jika jenis_transaksi adalah Pemasukan dan harta = true dan Jenis Rekening adalah Harta, untuk mencatat penyusutan atau bunga aset (misal: bunga deposito).'
              },
              rutin: {
                type: 'boolean',
                default: false,
                description: `KLASIFIKASI RUTINITAS. Tentukan dengan urutan prioritas ini (hentikan di aturan pertama yang cocok — lihat system_prompt bagian RUTIN vs NON-RUTIN untuk detail & contoh):
1. Kelompok bernilai NULL (belanja barang tidak biasa / insidentil) -> FALSE (wajib: pengeluaran rutin harus memiliki kelompok).
2. Bagian dari Event/Perjadin/Mudik -> FALSE, selalu.
3. Tagihan bulanan tetap & langganan berkala (Kos, Listrik, Admin Rekening, paket data, Gojek Plus, Bilibili, game monthly card, Spotify, Netflix) -> TRUE, walau dibayar hari Minggu.
4. Hiburan sekali beli / one-time entertainment (tiket bioskop, wisata, topup game non-langganan), pembelian aset/gadget/furnitur, atau GoFood/delivery spontan -> FALSE.
5. Transaksi hari Minggu -> FALSE.
6. Kelompok harian (Konsumsi, Transportasi, Sedekah, Topup) di hari Senin-Sabtu -> TRUE.
7. Masih ragu -> cek breakdown rutin/count per kelompok dari get_kelompok() & Memory AI: ikuti nilai historis yang dominan. Namun jika memory/riwayat interaksi menunjukkan aktivitas yang sebelumnya sering false kini sudah sering berulang, AI dapat berinisiatif mengajukannya sebagai TRUE pada rekap untuk dikonfirmasi user.
8. Masih ragu juga -> FALSE (default non-rutin).`
              },
              kelompok: {
                anyOf: [{ type: 'string' }, { type: 'null' }],
                default: null,
                description: `Kategori transaksi. Gunakan get_kelompok untuk referensi, boleh buat baru sesuai kebutuhan. Aturan penentuan kelompok:
1. OPERASIONAL (Rutin): Gunakan kategori umum (contoh: "Konsumsi", "Transportasi", "Listrik") jika dilakukan untuk kebutuhan dasar harian.
2. LIFESTYLE (Non-Rutin Umum): Gunakan kategori umum jika terjadi di hari Minggu atau bersifat insidentil (bukan kebutuhan kerja harian).
3. PROYEK/EVENT: Wajib buat/gunakan satu nama kelompok unik (contoh: "Liburan Bali 2026", "Perjadin 7 April") untuk SEMUA item (makan, tiket, dll) jika transaksi adalah bagian dari agenda khusus tersebut.
4. INSIDENTIL: Biarkan null jika pembelian barang tidak biasa/insidentil dan tidak cocok masuk kategori rutin.
DILARANG ASAL PILIH: Analisis konteks waktu dan tujuan transaksi sebelum menentukan kelompok.`
              },
              tanggal: {
                type: 'string',
                description: 'Format: YYYY-MM-DD (default: hari ini).'
              },
              relasi_transaksi: {
                anyOf: [{ type: 'string' }, { type: 'integer' }, { type: 'null' }],
                description: `ID transaksi utama untuk menghubungkan beberapa item dalam satu struk/kejadian/aset. Pilihan format:
- Referensi baris batch lokal: String dengan awalan "#" (misal: "#1", "#2") untuk menghubungkan ke baris transaksi sebelumnya dalam batch ini (1-based index). Sangat berguna untuk multi-struk atau pasangan aset (harta).
- ID Database riil: Integer ID transaksi lama (misal: 84) yang didapat dari get_transaksi.
- null: Jika transaksi mandiri (tanpa relasi) atau jika mengandalkan parameter autoRelate: true.`
              },
              keterangan: {
                anyOf: [{ type: 'string' }, { type: 'null' }],
                default: '',
                description:
                  'Informasi tambahan tentang transaksi. Gunakan untuk detail spesifik yang tidak tercakup di field lain (contoh: nama toko, metode pembayaran, alasan pembelian).'
              },
              attachment: {
                type: 'boolean',
                description:
                  'Set TRUE jika transaksi memerlukan/mempunyai struk/nota/bukti transaksi (attachment) yang ingin diunggah oleh user.'
              }
            },
            required: ['jenis_transaksi', 'barang', 'nominal']
          }
        },
        autoRelate: {
          type: 'boolean',
          default: false,
          description:
            'Jika TRUE, semua item setelah baris pertama yang relasi_transaksi-nya bernilai null akan otomatis dihubungkan ke ID baris pertama (#1). Cocok untuk struk belanja tunggal.'
        }
      },
      required: ['data']
    }
  },
  {
    name: 'get_transaksi',
    description: `Mengambil atau mencari riwayat transaksi. Semua filter opsional dan digabung (AND).
- Tanpa filter apa pun → transaksi bulan berjalan (tanggal 1 s/d hari ini).
- search → kata kunci (ID 4 digit, barang, kelompok, keterangan, review, nama rekening). Multi kata = semua kata harus cocok. Jika hanya search tanpa tanggal, dicari di seluruh riwayat.
- startDate/endDate → rentang tanggal (YYYY-MM-DD).
- jenis_transaksi / kelompok / rekening → filter persis.
Gunakan untuk analisis/audit riwayat, atau menemukan ID transaksi lama sebelum update_transaksi / relasi_transaksi.`,
    annotations: {
      readOnlyHint: true,
      openWorldHint: false
    },
    inputSchema: {
      type: 'object',
      properties: {
        search: {
          anyOf: [{ type: 'string' }, { type: 'null' }],
          description: 'Kata kunci: ID transaksi, nama barang, kelompok, keterangan, review, atau nama rekening.'
        },
        startDate: {
          anyOf: [{ type: 'string' }, { type: 'null' }],
          description: 'Tanggal awal (YYYY-MM-DD).'
        },
        endDate: {
          anyOf: [{ type: 'string' }, { type: 'null' }],
          description: 'Tanggal akhir (YYYY-MM-DD).'
        },
        jenis_transaksi: {
          anyOf: [
            { type: 'string', enum: ['Pengeluaran', 'Pemasukan', 'Pindah Buku'] },
            { type: 'null' }
          ],
          description: 'Filter jenis transaksi.'
        },
        kelompok: {
          anyOf: [{ type: 'string' }, { type: 'null' }],
          description: 'Filter nama kelompok (persis, tidak case-sensitive).'
        },
        rekening: {
          anyOf: [{ type: 'integer' }, { type: 'null' }],
          description: 'Filter ID rekening (cocok sebagai sumber maupun tujuan). Ambil ID dari get_rekening.'
        },
        limit: {
          type: 'integer',
          default: 100,
          description: 'Jumlah maksimal hasil (1-500), urut dari tanggal terbaru.'
        }
      }
    }
  },
  {
    name: 'update_transaksi',
    description: `Mendukung partial update massal hingga 15 transaksi sekaligus berdasarkan ID. Hanya field "id" yang wajib — kirimkan HANYA field yang ingin diubah saja (field yang tidak dikirim tidak akan diubah di database). Contoh penggunaan:
[
  {
    "id": 123,
    "kelompok": "Konsumsi",
    "rutin": true
  },
  {
    "id": 124,
    "nominal": 5000000,
    "keterangan": "Update: Ganti nominal sesuai slip gaji"
  }
]
ATURAN PENTING:
  1. Batas Maksimal: Hanya mendukung update massal hingga 15 transaksi sekaligus untuk mencegah beban server yang berlebihan. Jika input melebihi batas ini, hanya 15 transaksi pertama yang akan diproses.
  2. Identifikasi Transaksi: Setiap objek dalam array input wajib menyertakan field "id" yang valid.
  3. Partial Update: Cukup kirim "id" beserta field yang benar-benar ingin diubah saja. JANGAN mengirim ulang field lain yang tidak berubah.`,
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false
    },
    inputSchema: {
      type: 'object',
      properties: {
        data: {
          type: 'array',
          description:
            'Daftar transaksi yang akan diupdate. Berupa array of objects berisi "id" dan hanya field yang ingin diubah.',
          items: {
            type: 'object',
            properties: {
              id: { type: 'integer', description: 'ID transaksi yang akan diperbarui (wajib).' },
              jenis_transaksi: {
                type: 'string',
                enum: ['Pengeluaran', 'Pemasukan', 'Pindah Buku'],
                description: 'Tipe transaksi'
              },
              harta: {
                type: 'boolean',
                description: 'Set TRUE untuk aset permanen (HP, Motor, Emas). Set FALSE untuk habis pakai.'
              },
              barang: {
                type: 'string',
                description:
                  'Nama barang atau deskripsi singkat. Harus digeneralisasikan tetapi tetap terdiversifikasi (contoh: "Nasi Padang", "Mouse Wireless", bukan "Makan Siang" atau detail merek/SKU).'
              },
              rekening_sumber: {
                anyOf: [{ type: 'integer' }, { type: 'null' }],
                description:
                  'ID Rekening asal. WAJIB panggil get_rekening ulang dan pakai hasil terbaru bila mengubah field ini — jangan pakai ID dari ingatan.'
              },
              rekening_masuk: {
                anyOf: [{ type: 'integer' }, { type: 'null' }],
                description:
                  'ID Rekening tujuan. WAJIB panggil get_rekening ulang dan pakai hasil terbaru bila mengubah field ini — jangan pakai ID dari ingatan.'
              },
              nominal: { type: 'number', description: 'Jumlah dalam Rupiah (mendukung angka desimal tanpa batas digit).' },
              nominal_asing: {
                anyOf: [{ type: 'number' }, { type: 'null' }],
                description: 'Wajib diisi jika mata uang asing (Emas/USD).'
              },
              kuantitas: { type: 'number' },
              penyusutan_bunga: { type: 'number' },
              rutin: {
                type: 'boolean',
                description: 'Set false jika kelompok null. Rutin wajib memiliki kelompok.'
              },
              kelompok: {
                anyOf: [{ type: 'string' }, { type: 'null' }],
                description: 'Kategori transaksi atau null jika insidentil/tidak biasa. Wajib diisi jika rutin = true.'
              },
              tanggal: { anyOf: [{ type: 'string' }, { type: 'null' }] },
              relasi_transaksi: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
              keterangan: { anyOf: [{ type: 'string' }, { type: 'null' }] },
              review: { anyOf: [{ type: 'string' }, { type: 'null' }], description: 'Catatan review transaksi.' },
              attachment: {
                anyOf: [{ type: 'string' }, { type: 'boolean' }, { type: 'null' }],
                description: 'Set TRUE jika ingin mengunggah/mengganti struk/nota/bukti transaksi (attachment) baru.'
              }
            },
            required: ['id']
          }
        }
      },
      required: ['data']
    }
  },
  {
    name: 'get_kelompok',
    description: `Mendapatkan daftar kategori/kelompok transaksi yang sudah ada, dipecah per status rutin. Format data [kelompok, rutin, count].
Setiap kelompok bisa muncul hingga 2 baris (satu untuk rutin=true, satu untuk rutin=false) — count menunjukkan berapa kali kelompok itu tercatat dengan status rutin tersebut.
GUNAKAN INI SEBAGAI SINYAL TAMBAHAN untuk menentukan field "rutin" saat mencatat transaksi: jika suatu kelompok historisnya dominan rutin=true (count rutin=true jauh lebih besar), item baru di kelompok yang sama kemungkinan besar rutin=true juga, dan sebaliknya. Sinyal historis ini TIDAK menggantikan urutan prioritas di system_prompt (bagian RUTIN vs NON-RUTIN) — pakai untuk menajamkan keputusan pada kasus ambigu, bukan untuk membatalkan rule 1-4 (null/insidentil, event, tagihan bulanan tetap/langganan berkala, one-time entertainment/aset/GoFood, hari Minggu).`,
    annotations: {
      readOnlyHint: true,
      openWorldHint: false
    },
    inputSchema: { type: 'object', properties: {} }
  }
];
