import test from 'node:test';
import assert from 'node:assert/strict';
import initSqlJs from 'sql.js';
import { initSchemaStatements } from '../.test-dist/schema.js';
import { replayDeltas, newRecordId, queryAll } from '../.test-dist/tools/sqlite.js';

const SQL = await initSqlJs();

function freshDb() {
  const db = new SQL.Database();
  initSchemaStatements(db);
  return db;
}

function delta(id, ops, modifiedTime = '2026-12-05T10:00:00.000Z') {
  return { fileId: `f-${id}`, name: `delta_${id}.json`, modifiedTime, payload: { v: 1, id, ts: modifiedTime, ops } };
}

const insertWishlist = (id, nama) => ({
  sql: 'INSERT INTO WISHLIST (id, updated_at, nama) VALUES (?, ?, ?)',
  bind: [id, '2026-12-05 10:00:00', nama]
});

const count = (db, table) => queryAll(db, `SELECT COUNT(*) AS n FROM ${table}`)[0].n;

test('schema is at version 5 with SYNC_APPLIED and updated_at', () => {
  const db = freshDb();
  assert.equal(queryAll(db, 'PRAGMA user_version')[0].user_version, 5);
  const cols = queryAll(db, 'PRAGMA table_info(TRANSAKSI)').map((c) => c.name);
  assert.ok(cols.includes('updated_at'));
  assert.equal(count(db, 'SYNC_APPLIED'), 0);
});

test('a delta is applied exactly once and recorded in SYNC_APPLIED', () => {
  const db = freshDb();
  const d = delta('a1', [{ sql: "UPDATE WISHLIST SET nama = nama || '!' WHERE id = ?", bind: [1] }]);
  db.run("INSERT INTO WISHLIST (id, nama) VALUES (1, 'Tas')");
  replayDeltas(db, [d]);
  replayDeltas(db, [d]); // seen again (e.g. a compaction failed to delete it)
  assert.equal(queryAll(db, 'SELECT nama FROM WISHLIST WHERE id = 1')[0].nama, 'Tas!');
  assert.deepEqual(queryAll(db, 'SELECT delta_id FROM SYNC_APPLIED').map((r) => r.delta_id), ['a1']);
});

test('a delta uploaded during a compaction (older than the snapshot) is still applied', () => {
  const db = freshDb();
  db.run("INSERT INTO SYNC_APPLIED (delta_id) VALUES ('earlier')"); // not a legacy DB
  const late = delta('late', [insertWishlist(9300000000001, 'Sepatu')], '2026-12-05T09:00:00.000Z');
  replayDeltas(db, [late], '2026-12-05T10:00:00.000Z');
  assert.equal(count(db, 'WISHLIST'), 1);
});

test('legacy DB (empty SYNC_APPLIED): deltas older than the snapshot are marked, not re-applied', () => {
  const db = freshDb();
  const old = delta('old', [insertWishlist(9300000000002, 'Lama')], '2026-12-05T09:00:00.000Z');
  const fresh = delta('new', [insertWishlist(9300000000003, 'Baru')], '2026-12-05T11:00:00.000Z');
  replayDeltas(db, [old, fresh], '2026-12-05T10:00:00.000Z');
  assert.deepEqual(queryAll(db, 'SELECT nama FROM WISHLIST').map((r) => r.nama), ['Baru']);
  assert.equal(count(db, 'SYNC_APPLIED'), 2);
});

test('explicit-id insert whose row already exists is skipped; relative reference resolves', () => {
  const db = freshDb();
  const parentId = 9300000000010;
  db.run('INSERT INTO TRANSAKSI (id, jenis_transaksi, barang, nominal, kuantitas, tanggal) VALUES (?, ?, ?, ?, ?, ?)', [
    parentId,
    'Pengeluaran',
    'Nasi',
    21000,
    1,
    '2026-12-04'
  ]);
  const d = delta('rel', [
    {
      sql: 'INSERT INTO TRANSAKSI (id, jenis_transaksi, barang, nominal, kuantitas, tanggal) VALUES (?, ?, ?, ?, ?, ?)',
      bind: [parentId, 'Pengeluaran', 'Nasi', 21000, 1, '2026-12-04']
    },
    {
      sql: 'INSERT INTO TRANSAKSI (id, jenis_transaksi, barang, nominal, kuantitas, tanggal, relasi_transaksi) VALUES (?, ?, ?, ?, ?, ?, ?)',
      bind: [9300000000011, 'Pengeluaran', 'Biaya Admin', 1000, 1, '2026-12-04', null],
      relasiRefIndex: 0,
      relasiParamIndex: 6
    }
  ]);
  replayDeltas(db, [d]);
  assert.equal(count(db, 'TRANSAKSI'), 2);
  assert.equal(queryAll(db, 'SELECT relasi_transaksi FROM TRANSAKSI WHERE id = 9300000000011')[0].relasi_transaksi, parentId);
});

test('newRecordId is 13 digits, safe, and strictly increasing', () => {
  const ids = Array.from({ length: 1000 }, () => newRecordId());
  for (let i = 1; i < ids.length; i++) assert.ok(ids[i] > ids[i - 1]);
  assert.equal(String(ids[0]).length, 13);
  assert.ok(Number.isSafeInteger(ids.at(-1)));
});

test('rows waiting for a receipt get an upload link; others do not', async () => {
  const { executeCatatTransaksi, executeGetTransaksi, addUploadLinks } = await import('../.test-dist/tools/transaksi.js');
  const db = freshDb();
  const base = { jenis_transaksi: 'Pengeluaran', nominal: 1000, kuantitas: 1, tanggal: '2026-12-05' };
  const { result } = executeCatatTransaksi(db, {
    data: [
      { ...base, barang: 'Laptop', attachment: true },
      { ...base, barang: 'Nasi' }
    ]
  });
  addUploadLinks(db, 'catat_transaksi', result, 'https://arl.example/');
  assert.equal(result.uploads.length, 1);
  assert.equal(result.uploads[0].upload_url, `https://arl.example/#/attachment?id=${result.ids[0]}`);

  const list = executeGetTransaksi(db, {});
  addUploadLinks(db, 'get_transaksi', list, 'https://arl.example');
  assert.deepEqual(list.data.filter((r) => r.upload_url).map((r) => r.barang), ['Laptop']);
});

test('batchDeleteAppDataFiles deletes multiple files in a single Drive batch subrequest', async () => {
  const { batchDeleteAppDataFiles } = await import('../.test-dist/gdrive.js');
  const calls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return new Response('--batch\r\n--batch--', { status: 200 });
  };
  try {
    await batchDeleteAppDataFiles('tok', ['id-1', 'id-2', 'id-3']);
  } finally {
    globalThis.fetch = origFetch;
  }
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://www.googleapis.com/batch/drive/v3');
  assert.equal(calls[0].init.method, 'POST');
  assert.match(calls[0].init.body, /DELETE \/drive\/v3\/files\/id-1/);
  assert.match(calls[0].init.body, /DELETE \/drive\/v3\/files\/id-2/);
  assert.match(calls[0].init.body, /DELETE \/drive\/v3\/files\/id-3/);
});

test('loadSqliteWithDeltas caps per-invocation downloads and flags hasMoreDeltas', async () => {
  const { loadSqliteWithDeltas } = await import('../.test-dist/gdrive.js');
  const origFetch = globalThis.fetch;
  let downloadedDeltas = 0;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('aruslog.sqlite')) {
      return new Response(JSON.stringify({ files: [] }), { status: 200 });
    }
    if (u.includes("delta_'") || u.includes('delta_')) {
      const files = Array.from({ length: 5 }, (_, i) => ({
        id: `d${i}`,
        name: `delta_20261221T00000${i}Z_000${i}.json`,
        modifiedTime: `2026-12-21T00:00:0${i}.000Z`
      }));
      return new Response(JSON.stringify({ files }), { status: 200 });
    }
    downloadedDeltas += 1;
    return new Response(
      JSON.stringify({ v: 1, id: `id-${downloadedDeltas}`, ts: '2026-12-21T00:00:00Z', ops: [] }),
      { status: 200 }
    );
  };
  try {
    const res = await loadSqliteWithDeltas('tok', 3);
    assert.equal(res.deltas.length, 3);
    assert.equal(res.hasMoreDeltas, true);
    assert.equal(res.totalDeltaCount, 5);
    assert.equal(downloadedDeltas, 3);
  } finally {
    globalThis.fetch = origFetch;
  }
});
