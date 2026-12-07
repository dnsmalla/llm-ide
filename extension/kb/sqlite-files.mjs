// Filesystem helpers shared by the legacy import and the verified restore.
// Both copy SQLite files around, so they must treat -wal/-shm sidecars the same way.
import fs from 'fs';

export function closeQuietly(db) {
  try { if (db && db.open) db.close(); } catch { /* already closed */ }
}

export function sidecarState(file) {
  return { wal: fs.existsSync(`${file}-wal`), shm: fs.existsSync(`${file}-shm`) };
}

export function cleanupCreatedSidecars(file, before) {
  for (const [suffix, key] of [['-wal', 'wal'], ['-shm', 'shm']]) {
    const p = `${file}${suffix}`;
    if (before[key] || !fs.existsSync(p)) continue;
    // A non-empty WAL that we did not have before means a writer raced us; keep it
    // (deleting it could lose data) and let the caller's note/report show the folder
    // changed.
    try {
      if (suffix === '-wal' && fs.statSync(p).size > 0) continue;
      fs.unlinkSync(p);
    } catch { /* best effort: a leftover empty sidecar is harmless */ }
  }
}

export function fsyncPath(p) {
  const fd = fs.openSync(p, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

export function removeStrictIfExists(p) {
  if (!fs.existsSync(p) && !isSymlink(p)) return;
  fs.rmSync(p, { recursive: true, force: true });
}

export function isSymlink(p) {
  try { return fs.lstatSync(p).isSymbolicLink(); } catch { return false; }
}
