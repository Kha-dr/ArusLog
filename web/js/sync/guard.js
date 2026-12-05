import { db } from '../db/client.js';
import { getConnectedLocalFile, disconnectLocalFile } from '../db/local-file.js';
import * as gdrive from './gdrive.js';
import { escapeHtml } from '../utils.js';

export async function getLocalDbStats() {
  const [rekRow, txRow, localFile] = await Promise.all([
    db.queryOne('SELECT COUNT(*) AS cnt FROM REKENING').catch(() => ({ cnt: 0 })),
    db
      .queryOne('SELECT COUNT(*) AS cnt, MAX(tanggal) AS last_date FROM TRANSAKSI')
      .catch(() => ({ cnt: 0, last_date: null })),
    getConnectedLocalFile()
  ]);

  return {
    rekeningCount: Number(rekRow?.cnt ?? 0),
    txCount: Number(txRow?.cnt ?? 0),
    lastDate: txRow?.last_date || '-',
    localFile
  };
}

/**
 * Local -> Google protection: compares local data vs Google Drive before overwriting either side.
 */
export async function signInGoogleWithProtection() {
  const stats = await getLocalDbStats();
  const { remoteFile } = await gdrive.signIn({ skipPull: true });

  const hasLocalData = stats.rekeningCount > 0 || stats.txCount > 0 || Boolean(stats.localFile);
  if (!hasLocalData) {
    if (remoteFile) {
      await gdrive.pullIfNewer({ force: true });
      return { action: 'pulled_drive' };
    }
    await gdrive.saveToDrive({ force: true });
    return { action: 'uploaded_local' };
  }

  if (!remoteFile) {
    await gdrive.saveToDrive({ force: true });
    return { action: 'uploaded_local' };
  }

  // Both sides have data: merge, nothing is lost. Only legacy short-ID data can't be merged
  // (ids collide); then the user picks which copy to keep.
  try {
    const merged = await gdrive.mergeWithDrive();
    return { action: 'merged', ...merged };
  } catch (err) {
    if (!/ID lama/.test(err?.message || '')) throw err;
  }

  const keepDrive = window.Swal?.fire
    ? (
        await window.Swal.fire({
          title: 'Pilih data yang dipakai',
          icon: 'question',
          text: `Data lama tidak bisa digabung. Perangkat ini: ${stats.txCount} transaksi. Google Drive: diperbarui ${new Date(remoteFile.modifiedTime).toLocaleString('id-ID')}.`,
          showDenyButton: true,
          confirmButtonText: 'Pakai Drive',
          denyButtonText: 'Pakai Perangkat Ini'
        })
      ).isConfirmed
    : window.confirm('Data lama tidak bisa digabung.\nOK = pakai data Google Drive, Batal = pakai data perangkat ini.');

  if (keepDrive) {
    await disconnectLocalFile();
    await gdrive.pullIfNewer({ force: true });
    return { action: 'pulled_drive' };
  }
  await gdrive.saveToDrive({ force: true });
  return { action: 'uploaded_local' };
}

/**
 * Google -> Local protection: warns before loading/connecting a local SQLite file while signed in to Google Drive.
 * @param {string} incomingLabel
 * @returns {Promise<'proceed' | 'disconnect' | 'overwrite_drive' | 'cancel'>}
 */
export async function guardLocalImportWhileSignedIn(incomingLabel = 'file SQLite lokal') {
  if (!gdrive.isSignedIn()) return 'proceed';

  const [stats, profile] = await Promise.all([getLocalDbStats(), Promise.resolve(gdrive.getUserProfile())]);
  const accountLabel = profile?.email || profile?.name || 'Google Drive';

  if (window.Swal?.fire) {
    const res = await window.Swal.fire({
      title: 'Sedang Terhubung ke Google Drive',
      icon: 'warning',
      html: /*html*/ `
        <div class="text-start small">
          <p class="mb-2">Anda sedang masuk sebagai <strong>${escapeHtml(accountLabel)}</strong> (${escapeHtml(stats.rekeningCount)} rekening, ${escapeHtml(stats.txCount)} transaksi).</p>
          <p class="mb-0">Anda akan memuat <strong>${escapeHtml(incomingLabel)}</strong>. Pilih tindakan agar data Google Drive tidak tertimpa tanpa sengaja:</p>
        </div>
      `,
      showDenyButton: true,
      showCancelButton: true,
      confirmButtonText: 'Pindah ke Lokal & Putuskan Drive',
      denyButtonText: 'Muat Lokal & Timpa Drive',
      cancelButtonText: 'Batal',
      denyButtonColor: '#d20f39'
    });

    if (res.isConfirmed) {
      gdrive.signOut();
      return 'disconnect';
    }
    if (res.isDenied) {
      return 'overwrite_drive';
    }
    return 'cancel';
  }

  const ok = window.confirm(
    `Anda sedang terhubung ke Google Drive (${accountLabel}).\nPutuskan Google Drive agar file di Drive aman sebelum memuat "${incomingLabel}"?`
  );
  if (!ok) return 'cancel';
  gdrive.signOut();
  return 'disconnect';
}
