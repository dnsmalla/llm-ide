// Read an HTTP response body under a hard byte cap (content-length pre-check, then a streaming count).
// `tooLarge()` returns the caller's own error, so each connector keeps its error code and message.

/** @returns {Promise<Buffer>} an absent body is empty */
export async function readCappedBuffer(res, max, tooLarge) {
  const len = Number(res.headers?.get?.('content-length'));
  if (Number.isFinite(len) && len > max) { try { await res.body?.cancel?.(); } catch { /* ignore */ } throw tooLarge(); }
  const reader = res.body?.getReader?.();
  if (!reader) {
    if (res.body === null || res.body === undefined) return Buffer.alloc(0);
    const b = Buffer.from(await res.arrayBuffer());
    if (b.length > max) throw tooLarge();
    return b;
  }
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) { try { await reader.cancel(); } catch { /* ignore */ } throw tooLarge(); }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

export async function readCappedText(res, max, tooLarge) {
  return (await readCappedBuffer(res, max, tooLarge)).toString('utf8');
}
