import test from 'node:test';
import assert from 'node:assert/strict';
import { formatDriveApiError, formatGisError } from '../web/js/sync/gdrive-errors.js';

test('403 accessNotConfigured explains Google Drive API is disabled', () => {
  const raw = JSON.stringify({
    error: {
      code: 403,
      message: 'Google Drive API has not been used in project 717721539852 before or it is disabled.',
      errors: [{ reason: 'accessNotConfigured' }]
    }
  });
  const msg = formatDriveApiError(403, raw);
  assert.match(msg, /Google Drive API belum diaktifkan/i);
});

test('403 insufficientPermissions explains Drive appDataFolder permission is missing', () => {
  const raw = JSON.stringify({
    error: {
      code: 403,
      message: 'Insufficient Permission',
      errors: [{ reason: 'insufficientPermissions' }]
    }
  });
  const msg = formatDriveApiError(403, raw);
  assert.match(msg, /Izin akses Google Drive \(appDataFolder\) belum diberikan/i);
});

test('403 storageQuotaExceeded explains Drive storage is full', () => {
  const raw = JSON.stringify({
    error: {
      code: 403,
      message: 'The user has exceeded their Drive storage quota.',
      errors: [{ reason: 'storageQuotaExceeded' }]
    }
  });
  const msg = formatDriveApiError(403, raw);
  assert.match(msg, /Penyimpanan Google Drive penuh/i);
});

test('403 rateLimitExceeded explains rate limit', () => {
  const raw = JSON.stringify({
    error: {
      code: 403,
      message: 'User Rate Limit Exceeded',
      errors: [{ reason: 'userRateLimitExceeded' }]
    }
  });
  const msg = formatDriveApiError(403, raw);
  assert.match(msg, /Batas permintaan Google Drive terlampaui/i);
});

test('403 unknown reason returns clean 403 message', () => {
  const raw = JSON.stringify({
    error: {
      code: 403,
      message: 'Forbidden by policy',
      errors: [{ reason: 'domainPolicy' }]
    }
  });
  const msg = formatDriveApiError(403, raw);
  assert.equal(msg, 'Akses Google Drive ditolak (403): Forbidden by policy');
});

test('401 returns expired session message', () => {
  const msg = formatDriveApiError(401, '{"error":{"message":"Invalid Credentials"}}');
  assert.match(msg, /Sesi Google Drive berakhir atau tidak valid/i);
});

test('generic HTTP errors (400, 404, 429, 502 HTML, 418) are formatted cleanly without HTML dumps', () => {
  assert.equal(
    formatDriveApiError(400, '{"error":{"message":"Invalid query"}}'),
    'Permintaan ke Google Drive tidak valid (400): Invalid query'
  );
  assert.equal(formatDriveApiError(404, ''), 'Data atau file di Google Drive tidak ditemukan (404).');
  assert.match(formatDriveApiError(429, ''), /Terlalu banyak permintaan ke Google Drive \(429\)/i);
  assert.equal(
    formatDriveApiError(502, '<!DOCTYPE html><html><body>502 Bad Gateway</body></html>'),
    'Server Google Drive sedang bermasalah (502). Coba lagi beberapa saat.'
  );
  assert.equal(formatDriveApiError(418, 'Teapot'), 'Google Drive API error (418): Teapot');
});

test('formatGisError handles popup_closed, popup_failed_to_open, and fallback', () => {
  assert.match(formatGisError({ type: 'popup_closed' }), /ditutup sebelum selesai/i);
  assert.match(formatGisError({ type: 'popup_failed_to_open' }), /diblokir browser/i);
  assert.equal(formatGisError({ message: 'Custom error' }), 'Custom error');
});
