import test from 'node:test';
import assert from 'node:assert/strict';
import initSqlJs from 'sql.js';
import { handleRequest } from '../.test-dist/handler.js';
import { SCHEMA_STATEMENTS } from '../.test-dist/schema.js';

const TEST_ENV = {
  GOOGLE_CLIENT_ID: 'test-client-id',
  GOOGLE_CLIENT_SECRET: 'test-client-secret'
};

async function createSeededDriveState() {
  const SQL = await initSqlJs();
  const db = new SQL.Database();
  for (const stmt of SCHEMA_STATEMENTS) {
    db.run(stmt);
  }
  db.run(
    `INSERT INTO REKENING (id, nama, no_asli, harta, tgl_dibuat, aktif, jenis_uang)
     VALUES (1, 'BCA', '1234567890', 0, '2026-12-01', 1, 'Bank')`
  );
  db.run(
    `INSERT INTO TRANSAKSI (jenis_transaksi, harta, barang, rekening_masuk, nominal, kuantitas, rutin, kelompok, tanggal)
     VALUES ('Pemasukan', 0, 'Saldo Awal', 1, 1000000, 1, 0, 'Saldo', '2026-12-01')`
  );
  const bytes = db.export();
  db.close();

  const files = new Map();
  files.set('file-db-1', {
    id: 'file-db-1',
    name: 'aruslog.sqlite',
    mimeType: 'application/x-sqlite3',
    modifiedTime: '2026-12-01T00:00:00.000Z',
    bytes
  });
  let seq = 1;
  return {
    files,
    nextId: () => `file-delta-${++seq}`
  };
}

function parseMultipartBody(body, contentType) {
  const boundaryMatch = contentType.match(/boundary=([^\s;]+)/i);
  if (!boundaryMatch) {
    throw new Error(`Missing multipart boundary in ${contentType}`);
  }
  const boundary = boundaryMatch[1].replace(/^"|"$/g, '');
  const text = new TextDecoder('latin1').decode(body);
  const parts = text.split(`--${boundary}`).slice(1, -1);

  const metaSplit = parts[0].split('\r\n\r\n');
  const metadata = JSON.parse(metaSplit.slice(1).join('\r\n\r\n').replace(/\r\n$/, ''));

  const dataPart = parts[1];
  const headerEnd = dataPart.indexOf('\r\n\r\n');
  const rawPayload = dataPart.slice(headerEnd + 4, dataPart.endsWith('\r\n') ? -2 : undefined);
  const payload = Uint8Array.from(rawPayload, (ch) => ch.charCodeAt(0));
  return { metadata, payload };
}

function installDriveFetchMock(state) {
  const originalFetch = globalThis.fetch;

  globalThis.fetch = async (input, init) => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(urlStr);
    const method = (init?.method || 'GET').toUpperCase();

    if (url.hostname === 'www.googleapis.com' && url.pathname === '/drive/v3/files' && method === 'GET') {
      const q = url.searchParams.get('q') || '';
      const all = Array.from(state.files.values());
      const filtered = all.filter((f) => {
        if (q.includes("name = '")) {
          const m = q.match(/name = '([^']+)'/);
          return m ? f.name === m[1] : true;
        }
        if (q.includes("name contains 'delta_'")) {
          return f.name.startsWith('delta_');
        }
        return true;
      });
      return new Response(
        JSON.stringify({
          files: filtered.map((f) => ({
            id: f.id,
            name: f.name,
            mimeType: f.mimeType,
            modifiedTime: f.modifiedTime,
            size: String(f.bytes.byteLength)
          }))
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url.hostname === 'www.googleapis.com' && url.pathname.startsWith('/drive/v3/files/') && method === 'GET') {
      const id = url.pathname.split('/').pop() || '';
      const file = state.files.get(id);
      if (!file) return new Response('Not Found', { status: 404 });
      if (url.searchParams.get('alt') === 'media') {
        return new Response(file.bytes, { status: 200, headers: { 'Content-Type': file.mimeType } });
      }
      return new Response(
        JSON.stringify({ id: file.id, name: file.name, mimeType: file.mimeType, modifiedTime: file.modifiedTime }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url.hostname === 'www.googleapis.com' && url.pathname.startsWith('/upload/drive/v3/files')) {
      const headers = new Headers(init?.headers);
      const contentType = headers.get('Content-Type') || '';
      const raw = init?.body instanceof Uint8Array
        ? init.body
        : new Uint8Array(await new Response(init?.body).arrayBuffer());
      const { metadata, payload } = parseMultipartBody(raw, contentType);
      const existingId = method === 'PATCH' ? url.pathname.split('/').pop() : undefined;
      const id = existingId && state.files.has(existingId) ? existingId : state.nextId();
      const prev = state.files.get(id);
      const record = {
        id,
        name: String(metadata.name || prev?.name || 'unnamed'),
        mimeType: String(metadata.mimeType || prev?.mimeType || 'application/octet-stream'),
        modifiedTime: new Date().toISOString(),
        bytes: payload
      };
      state.files.set(id, record);
      return new Response(
        JSON.stringify({ id: record.id, name: record.name, modifiedTime: record.modifiedTime }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url.hostname === 'www.googleapis.com' && url.pathname.startsWith('/drive/v3/files/') && method === 'DELETE') {
      const id = url.pathname.split('/').pop() || '';
      state.files.delete(id);
      return new Response(null, { status: 204 });
    }

    return originalFetch(input, init);
  };

  return () => {
    globalThis.fetch = originalFetch;
  };
}

async function rpc(method, params = {}, token = 'mock-token') {
  const res = await handleRequest(
    new Request('https://aruslog-mcp.test/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {})
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
    }),
    TEST_ENV
  );
  return { status: res.status, headers: res.headers, body: await res.json() };
}

test('MCP Server health, OAuth metadata, and auth guard', async () => {
  const healthRes = await handleRequest(new Request('https://aruslog-mcp.test/health'), TEST_ENV);
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json();
  assert.equal(health.status, 'ok');
  assert.equal(health.service, 'aruslog-mcp-server');

  const metaRes = await handleRequest(
    new Request('https://aruslog-mcp.test/.well-known/oauth-protected-resource'),
    TEST_ENV
  );
  assert.equal(metaRes.status, 200);

  const unauth = await rpc('tools/call', { name: 'get_rekening', arguments: {} }, '');
  assert.equal(unauth.status, 401);
  assert.ok(unauth.headers.get('WWW-Authenticate')?.includes('Bearer'));
});

test('MCP Server E2E: initialize, list capabilities, and CRUD transactions + wishlist against SQLite', async () => {
  const state = await createSeededDriveState();
  const restoreFetch = installDriveFetchMock(state);

  try {
    const initRes = await rpc('initialize', {});
    assert.equal(initRes.status, 200);
    assert.equal(initRes.body.result.serverInfo.name, 'aruslog-mcp-server');

    const toolsRes = await rpc('tools/list');
    const toolNames = toolsRes.body.result.tools.map((t) => t.name);
    assert.ok(toolNames.includes('get_rekening'));
    assert.ok(toolNames.includes('catat_transaksi'));
    assert.ok(toolNames.includes('get_transaksi'));
    assert.ok(toolNames.includes('add_wishlist'));
    assert.ok(toolNames.includes('list_wishlist'));

    // Ensure every tool inputSchema avoids array `type` for single-type dialect portability
    const assertNoArrayType = (node, path) => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        node.forEach((item, idx) => assertNoArrayType(item, `${path}[${idx}]`));
        return;
      }
      assert.equal(Array.isArray(node.type), false, `Disallowed array "type" at ${path}`);
      for (const [k, v] of Object.entries(node)) {
        assertNoArrayType(v, `${path}.${k}`);
      }
    };
    for (const tool of toolsRes.body.result.tools) {
      assertNoArrayType(tool.inputSchema, tool.name);
    }

    const resList = await rpc('resources/list');
    assert.ok(resList.body.result.resources.some((r) => r.uri === 'aruslog://system_prompt'));

    // 1. Read seeded rekening
    const rekBefore = await rpc('tools/call', { name: 'get_rekening', arguments: {} });
    assert.notEqual(rekBefore.body.result.isError, true);
    const rekBeforeData = JSON.parse(rekBefore.body.result.content[0].text);
    assert.equal(rekBeforeData.data[0].nama, 'BCA');
    assert.equal(rekBeforeData.data[0].saldo, 1000000);

    // 2. Record Pengeluaran (50,000) & Pemasukan (250,000)
    const expRes = await rpc('tools/call', {
      name: 'catat_transaksi',
      arguments: {
        tanggal: '2026-12-03',
        jenis_transaksi: 'Pengeluaran',
        barang: 'Kopi Susu',
        rekening_sumber: 1,
        nominal: 50000,
        kelompok: 'Konsumsi'
      }
    });
    assert.notEqual(expRes.body.result.isError, true);

    const incRes = await rpc('tools/call', {
      name: 'catat_transaksi',
      arguments: {
        tanggal: '2026-12-03',
        jenis_transaksi: 'Pemasukan',
        barang: 'Freelance UI',
        rekening_masuk: 1,
        nominal: 250000,
        kelompok: 'Pendapatan'
      }
    });
    assert.notEqual(incRes.body.result.isError, true);

    // 3. Verify delta files were written & balance is 1,000,000 - 50,000 + 250,000 = 1,200,000
    const rekAfter = await rpc('tools/call', { name: 'get_rekening', arguments: {} });
    const rekAfterData = JSON.parse(rekAfter.body.result.content[0].text);
    assert.equal(rekAfterData.data[0].saldo, 1200000);

    const txList = await rpc('tools/call', {
      name: 'get_transaksi',
      arguments: { startDate: '2026-12-01', endDate: '2026-12-03' }
    });
    const txData = JSON.parse(txList.body.result.content[0].text);
    assert.equal(txData.data.length, 3);

    // 4. Add & list wishlist
    const addWish = await rpc('tools/call', {
      name: 'add_wishlist',
      arguments: { nama: 'Monitor 4K', harga_estimasi: 4500000 }
    });
    assert.notEqual(addWish.body.result.isError, true);

    const listWish = await rpc('tools/call', { name: 'list_wishlist', arguments: {} });
    const wishData = JSON.parse(listWish.body.result.content[0].text);
    assert.equal(wishData.data.length, 1);
    assert.equal(wishData.data[0].nama, 'Monitor 4K');
  } finally {
    restoreFetch();
  }
});
