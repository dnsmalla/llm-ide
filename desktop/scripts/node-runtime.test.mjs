import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DownloadError, PIN, downloadFailureMessage, fetchNodeRuntime, hostTarget, nodeFileName, pinFor, shasumFor, verifyHashes } from './node-runtime.mjs';

const H = 'a'.repeat(64);

test('every pinned target has a well-formed sha256, a file named for the version, and the four ship targets exist', () => {
  for (const t of ['darwin-arm64', 'darwin-x64', 'win32-x64', 'linux-x64']) {
    const e = pinFor(t);
    assert.match(e.sha256, /^[0-9a-f]{64}$/, t);
    assert.ok(e.file.startsWith(`node-v${PIN.version}-`), t);
    assert.ok(/\.(tar\.gz|zip)$/.test(e.file), t);
  }
  assert.throws(() => pinFor('freebsd-x64'), /no pinned Node runtime/);
  assert.match(PIN.version, /^22\.\d+\.\d+$/, 'better-sqlite3 13 needs node >= 22; LTS line is 22');
});

test('shasumFor reads the published line for exactly that file', () => {
  const body = `${H}  node-v1-darwin-arm64.tar.gz\n${'b'.repeat(64)}  node-v1-win-x64.zip\n${'c'.repeat(64)} *node-v1-linux-x64.tar.gz\n`;
  assert.equal(shasumFor(body, 'node-v1-win-x64.zip'), 'b'.repeat(64));
  assert.equal(shasumFor(body, 'node-v1-linux-x64.tar.gz'), 'c'.repeat(64));
  assert.equal(shasumFor(body, 'node-v1-darwin-x64.tar.gz'), null);
  assert.equal(shasumFor('garbage', 'x'), null);
});

test('verifyHashes fails closed on any mismatch or a missing published line', () => {
  const ok = { file: 'f', actual: H, pinned: H, published: H };
  assert.doesNotThrow(() => verifyHashes(ok));
  assert.throws(() => verifyHashes({ ...ok, actual: 'b'.repeat(64) }), /does not match the pinned/);
  assert.throws(() => verifyHashes({ ...ok, published: 'b'.repeat(64) }), /differs from nodejs.org/);
  assert.throws(() => verifyHashes({ ...ok, published: null }), /not listed/);
});

test('node file name per target and host target format', () => {
  assert.equal(nodeFileName('win32-x64'), 'node.exe');
  assert.equal(nodeFileName('darwin-arm64'), 'node');
  assert.equal(hostTarget(), `${process.platform}-${process.arch}`);
});

test('a download failure names the host and the error code in one sentence', () => {
  const cause = Object.assign(new Error('getaddrinfo ENOTFOUND nodejs.org'), { code: 'ENOTFOUND' });
  const text = downloadFailureMessage('https://nodejs.org/dist/v22.23.4/SHASUMS256.txt', { cause, message: 'fetch failed' }, '22.23.4');
  assert.equal(text, 'Could not download Node 22.23.4 from nodejs.org (ENOTFOUND). Check the network or proxy and run the build again.');
  assert.ok(!text.includes('\n') && !text.includes(' at '), 'no stack text');
});

test('a failure without an error code falls back to its message, and an HTTP answer names its status', () => {
  assert.match(downloadFailureMessage('https://nodejs.org/dist/x', new TypeError('fetch failed'), '1.2.3'),
    /^Could not download Node 1\.2\.3 from nodejs\.org \(fetch failed\)\. /);
  assert.match(downloadFailureMessage('https://nodejs.org/dist/x', { status: 404 }, '1.2.3'),
    /^Could not download Node 1\.2\.3 from nodejs\.org \(HTTP 404\)\. /);
  assert.match(downloadFailureMessage('https://nodejs.org/dist/x', { cause: { code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' } }, '1.2.3'),
    /\(UNABLE_TO_VERIFY_LEAF_SIGNATURE\)/);
});

test('a failed fetch throws a DownloadError sentence and leaves no archive or partial file in the cache', async (t) => {
  const cacheDir = mkdtempSync(join(tmpdir(), 'node-cache-test-'));
  t.after(() => rmSync(cacheDir, { recursive: true, force: true }));
  const original = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNRESET'), { code: 'ECONNRESET' }) });
  };
  t.after(() => { globalThis.fetch = original; });
  await assert.rejects(fetchNodeRuntime('darwin-arm64', { cacheDir }), (err) => {
    assert.ok(err instanceof DownloadError);
    assert.equal(err.message, `Could not download Node ${PIN.version} from nodejs.org (ECONNRESET). Check the network or proxy and run the build again.`);
    return true;
  });
  assert.deepEqual(readdirSync(cacheDir), []);
});

// Two builds can share the cache: temporary names carry the pid so neither writes the other's file.
test('the cache writes its temporary archive and unpack folder under per-process names', async () => {
  const { readFileSync } = await import('node:fs');
  const source = readFileSync(new URL('./node-runtime.mjs', import.meta.url), 'utf8');
  assert.match(source, /`\$\{dest\}\.part-\$\{process\.pid\}`/);
  assert.match(source, /`unpacked-\$\{target\}-\$\{PIN\.version\}-\$\{process\.pid\}`/);
});
