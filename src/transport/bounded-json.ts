/** Bounded response read, including decompressed streams without Content-Length. */
export class ResponseTooLarge extends Error {}
export class ResponseBodyUnavailable extends Error {}
export async function readBoundedJson(response: Response, maxBytes: number,
  decode?: (bytes: Uint8Array) => unknown): Promise<unknown> {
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
      let part: Awaited<ReturnType<typeof reader.read>>;
      try { part = await reader.read(); }
      catch (cause) {
        if (!decode) throw cause;
        throw new ResponseBodyUnavailable('HTTP response body was interrupted', { cause });
      }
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
    return decode ? decode(bytes) : JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } finally { reader.releaseLock(); }
}

/** Strict UTF-8 and unambiguous fields for signed request envelopes. Caller bounds bytes before reading. */
export function parseSignedJson(bytes: Uint8Array): unknown {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const parsed: unknown = JSON.parse(text);
  // Scan already-valid JSON. Only a string followed by a colon can be an object key.
  const scopes: Array<Set<string> | undefined> = [];
  for (let at = 0; at < text.length; at++) {
    const ch = text[at];
    if (ch === '{' || ch === '[') {
      if (scopes.length >= 20) throw new Error('Signed JSON nesting limit');
      scopes.push(ch === '{' ? new Set() : undefined);
    } else if (ch === '}' || ch === ']') {
      scopes.pop();
    } else if (ch === '"') {
      const start = at++;
      while (text[at] !== '"') {
        if (text[at] === '\\') at++;
        at++;
      }
      let next = at + 1;
      while (next < text.length && ' \n\t\r'.includes(text[next]!)) next++;
      if (text[next] === ':') {
        const scope = scopes.at(-1)!;
        const key: string = JSON.parse(text.slice(start, at + 1));
        if (scope.has(key)) throw new Error('Duplicate signed JSON field');
        scope.add(key);
      }
    }
  }
  return parsed;
}
