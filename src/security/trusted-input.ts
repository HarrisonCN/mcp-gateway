import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';

/** Read a bounded public JSON artifact. Pin SHA-256 out of band when it supplies trust, not merely data. */
export function readBoundedJson(path: string, maximumBytes: number, expectedDigest?: string): unknown {
  if (!Number.isSafeInteger(maximumBytes) || maximumBytes <= 0 ||
      (expectedDigest !== undefined && !/^[0-9a-f]{64}$/.test(expectedDigest))) throw new Error('Invalid input limit or digest');
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > maximumBytes) throw new Error('Input must be a regular file within the size limit');
    const buf = Buffer.alloc(st.size + 1);
    let offset = 0;
    while (offset < buf.length) {
      const n = readSync(fd, buf, offset, buf.length - offset, offset);
      if (!n) break;
      offset += n;
    }
    if (offset !== st.size) throw new Error('JSON input changed while reading');
    const bytes = buf.subarray(0, offset);
    if (expectedDigest && createHash('sha256').update(bytes).digest('hex') !== expectedDigest) {
      throw new Error('Input SHA-256 does not match the independently provided pin');
    }
    try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
    catch { throw new Error('Invalid JSON input'); }
  } finally { closeSync(fd); }
}
