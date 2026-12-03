import { db, saveAttachment, readAttachment, listAttachments } from './client.js';

const HANDLE_IDB_NAME = 'aruslog-local-handle';
const HANDLE_STORE = 'handles';
const HANDLE_KEY = 'active-sqlite';
const DIR_HANDLE_KEY = 'active-dir';

let autoSaveUnsubscribe = null;
let saveDebounceTimer = null;

export function isFileSystemAccessSupported() {
  return typeof window !== 'undefined' && typeof window.showOpenFilePicker === 'function';
}

export function isSaveFilePickerSupported() {
  return typeof window !== 'undefined' && typeof window.showSaveFilePicker === 'function';
}

export function isDirectoryPickerSupported() {
  return typeof window !== 'undefined' && typeof window.showDirectoryPicker === 'function';
}

function openHandleIdb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const req = indexedDB.open(HANDLE_IDB_NAME, 1);
    req.onupgradeneeded = () => {
      const idb = req.result;
      if (!idb.objectStoreNames.contains(HANDLE_STORE)) {
        idb.createObjectStore(HANDLE_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Failed to open handle IDB'));
  });
}

async function readStoredHandle(key = HANDLE_KEY) {
  const idb = await openHandleIdb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = idb.transaction(HANDLE_STORE, 'readonly');
      const req = tx.objectStore(HANDLE_STORE).get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error || new Error('Failed to read file handle'));
    });
  } finally {
    idb.close();
  }
}

async function writeStoredHandle(handle, key = HANDLE_KEY) {
  const idb = await openHandleIdb();
  try {
    await new Promise((resolve, reject) => {
      const tx = idb.transaction(HANDLE_STORE, 'readwrite');
      const store = tx.objectStore(HANDLE_STORE);
      const req = handle ? store.put(handle, key) : store.delete(key);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error || new Error('Failed to store file handle'));
    });
  } finally {
    idb.close();
  }
}

export async function getConnectedLocalFile() {
  try {
    const [handle, dirHandle] = await Promise.all([
      readStoredHandle(HANDLE_KEY),
      readStoredHandle(DIR_HANDLE_KEY)
    ]);
    if (!handle) return null;
    const fileName = handle.name || 'local.sqlite';
    const displayName = dirHandle?.name ? `${dirHandle.name}/${fileName}` : fileName;
    return { name: displayName, fileName, handle, dirHandle, isFolder: Boolean(dirHandle) };
  } catch {
    return null;
  }
}

export async function disconnectLocalFile() {
  try {
    const attDir = await getAttachmentsSubdir(false);
    if (attDir) {
      for await (const entry of attDir.values()) {
        if (entry.kind !== 'file') continue;
        const existing = await readAttachment(entry.name);
        if (!existing) {
          const file = await entry.getFile();
          await saveAttachment(entry.name, file);
        }
      }
    }
  } catch (err) {
    console.warn('Failed to copy local folder attachments to OPFS before disconnect:', err);
  }
  await Promise.all([
    writeStoredHandle(null, HANDLE_KEY),
    writeStoredHandle(null, DIR_HANDLE_KEY)
  ]);
}

export async function connectLocalSqliteFile() {
  if (!isFileSystemAccessSupported()) {
    throw new Error('Browser tidak mendukung File System Access API.');
  }

  const [handle] = await window.showOpenFilePicker({
    multiple: false,
    types: [
      {
        description: 'SQLite Database',
        accept: {
          'application/x-sqlite3': ['.sqlite', '.sqlite3', '.db']
        }
      }
    ]
  });

  if (!handle) {
    throw new Error('Pemilihan file dibatalkan.');
  }

  let perm = await handle.queryPermission({ mode: 'readwrite' });
  if (perm !== 'granted') {
    perm = await handle.requestPermission({ mode: 'readwrite' });
  }
  if (perm !== 'granted') {
    throw new Error('Izin tulis ke file SQLite lokal ditolak.');
  }

  const file = await handle.getFile();
  const bytes = new Uint8Array(await file.arrayBuffer());
  await db.importDb(bytes);
  await writeStoredHandle(handle, HANDLE_KEY);
  await writeStoredHandle(null, DIR_HANDLE_KEY);

  return { name: handle.name || file.name };
}

export async function connectLocalDirectory(defaultDbName = 'aruslog.sqlite') {
  if (!isDirectoryPickerSupported()) {
    throw new Error('Browser tidak mendukung pemilihan folder lokal (showDirectoryPicker).');
  }

  const dirHandle = await window.showDirectoryPicker({ mode: 'readwrite' });
  if (!dirHandle) {
    throw new Error('Pemilihan folder dibatalkan.');
  }

  let perm = await dirHandle.queryPermission({ mode: 'readwrite' });
  if (perm !== 'granted') {
    perm = await dirHandle.requestPermission({ mode: 'readwrite' });
  }
  if (perm !== 'granted') {
    throw new Error('Izin baca/tulis ke folder lokal ditolak.');
  }

  let fileHandle = null;
  for await (const entry of dirHandle.values()) {
    if (entry.kind === 'file' && /\.(sqlite3?|db)$/i.test(entry.name)) {
      fileHandle = entry;
      if (entry.name.toLowerCase() === defaultDbName.toLowerCase()) break;
    }
  }

  if (fileHandle) {
    const file = await fileHandle.getFile();
    const bytes = new Uint8Array(await file.arrayBuffer());
    await db.importDb(bytes);
  } else {
    fileHandle = await dirHandle.getFileHandle(defaultDbName, { create: true });
    const bytes = await db.exportDb();
    const writable = await fileHandle.createWritable();
    await writable.write(bytes);
    await writable.close();

    // Migrate existing OPFS/IDB attachments into the newly initialized folder
    try {
      const names = await listAttachments();
      if (names?.length) {
        const attDir = await dirHandle.getDirectoryHandle('attachments', { create: true });
        for (const name of names) {
          const blob = await readAttachment(name);
          if (!blob) continue;
          const attHandle = await attDir.getFileHandle(name, { create: true });
          const attWriter = await attHandle.createWritable();
          await attWriter.write(blob);
          await attWriter.close();
        }
      }
    } catch (err) {
      console.warn('Failed to copy OPFS attachments to local folder:', err);
    }
  }

  await writeStoredHandle(fileHandle, HANDLE_KEY);
  await writeStoredHandle(dirHandle, DIR_HANDLE_KEY);

  return { name: `${dirHandle.name}/${fileHandle.name}` };
}

async function getAttachmentsSubdir(create = false) {
  const dirHandle = await readStoredHandle(DIR_HANDLE_KEY);
  if (!dirHandle) return null;
  const mode = create ? 'readwrite' : 'read';
  const perm = await dirHandle.queryPermission({ mode });
  if (perm !== 'granted') return null;
  return dirHandle.getDirectoryHandle('attachments', { create });
}

export async function saveAttachmentToLocalDir(filename, blob) {
  if (!filename || !blob) return false;
  const attDir = await getAttachmentsSubdir(true);
  if (!attDir) return false;
  const fileHandle = await attDir.getFileHandle(filename, { create: true });
  const writable = await fileHandle.createWritable();
  await writable.write(blob);
  await writable.close();
  return true;
}

export async function readAttachmentFromLocalDir(filename) {
  if (!filename) return null;
  try {
    const attDir = await getAttachmentsSubdir(false);
    if (!attDir) return null;
    const fileHandle = await attDir.getFileHandle(filename);
    return await fileHandle.getFile();
  } catch {
    return null;
  }
}

export async function createLocalSqliteFile(suggestedName = 'aruslog.sqlite') {
  if (!isSaveFilePickerSupported()) {
    throw new Error('Browser tidak mendukung pembuatan file lokal langsung.');
  }

  const handle = await window.showSaveFilePicker({
    suggestedName,
    types: [
      {
        description: 'SQLite Database',
        accept: {
          'application/x-sqlite3': ['.sqlite', '.sqlite3', '.db']
        }
      }
    ]
  });

  if (!handle) {
    throw new Error('Pembuatan file dibatalkan.');
  }

  let perm = await handle.queryPermission({ mode: 'readwrite' });
  if (perm !== 'granted') {
    perm = await handle.requestPermission({ mode: 'readwrite' });
  }
  if (perm !== 'granted') {
    throw new Error('Izin tulis ke file SQLite lokal ditolak.');
  }

  const bytes = await db.exportDb();
  const writable = await handle.createWritable();
  await writable.write(bytes);
  await writable.close();
  await writeStoredHandle(handle);

  return { name: handle.name || suggestedName };
}

export async function syncWriteToLocalFile() {
  const info = await getConnectedLocalFile();
  if (!info?.handle) return false;

  const perm = await info.handle.queryPermission({ mode: 'readwrite' });
  if (perm !== 'granted') return false;

  const bytes = await db.exportDb();
  const writable = await info.handle.createWritable();
  await writable.write(bytes);
  await writable.close();
  return true;
}

export function enableLocalFileAutoSave() {
  if (autoSaveUnsubscribe) return;
  autoSaveUnsubscribe = db.onWrite((event) => {
    if (event?.type === 'importDb') return;
    if (saveDebounceTimer) clearTimeout(saveDebounceTimer);
    saveDebounceTimer = setTimeout(() => {
      syncWriteToLocalFile().catch((err) => {
        console.warn('Auto-save to connected local SQLite file failed:', err);
      });
    }, 500);
  });
}
