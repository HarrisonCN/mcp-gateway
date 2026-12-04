/** Bounded response read, including decompressed streams without Content-Length. */
export class ResponseTooLarge extends Error {}
export async function readBoundedJson(response: Response, maxBytes: number): Promise<unknown> {
  const size = response.headers.get('content-length');
  if (size !== null && Number(size) > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new ResponseTooLarge('HTTP response exceeded the configured ceiling');
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Empty HTTP response');
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      total += part.value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new ResponseTooLarge('HTTP response exceeded the configured ceiling');
      }
      chunks.push(part.value);
    }
    const bytes = new Uint8Array(total);
    let at = 0;
    for (const chunk of chunks) { bytes.set(chunk, at); at += chunk.byteLength; }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } finally { reader.releaseLock(); }
}
