// One temp-file + rename writer. The target is either the old file or the whole new one, never a torn mix.
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

/**
 * @param {string} file
 * @param {string | Buffer} body
 * @param {{ mode?: number, mkdir?: boolean, fsync?: boolean, tmp?: string }} [opts]
 *   mode: file mode (default: the process umask's); mkdir: create the parent (0o700) first;
 *   fsync: flush the file before the rename and the directory after it;
 *   tmp: a fixed temp path, reused (truncated) on each write, instead of a unique exclusive one.
 */
export function writeFileAtomic(file, body, { mode, mkdir = false, fsync = false, tmp: fixedTmp } = {}) {
  if (mkdir) fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = fixedTmp ?? `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    const fd = fs.openSync(tmp, fixedTmp ? 'w' : 'wx', mode);
    try {
      fs.writeFileSync(fd, body, 'utf8');
      if (fsync) fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* already gone */ }
    throw err;
  }
  if (fsync) {
    const dfd = fs.openSync(path.dirname(file), 'r');
    try { fs.fsyncSync(dfd); } finally { fs.closeSync(dfd); }
  }
}
