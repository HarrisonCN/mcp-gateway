import { checkServerIdentity } from 'node:tls';
import { createHash, timingSafeEqual, X509Certificate } from 'node:crypto';
import type { IncomingMessage, ServerResponse, Server } from 'node:http';
import { request } from 'node:https';
import { isAbsolute } from 'node:path';
import { z } from 'zod';

import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
export function protectedText(path: string, limit: number, secret: boolean): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || st.size < 1 || st.size > limit ||
        (secret ? st.uid !== process.getuid?.() || !!(st.mode & 0o077) : !!(st.mode & 0o022))) {
      throw new Error('Unprotected or oversized trust service file');
    }
    const buf = Buffer.alloc(st.size + 1);
    let at = 0;
    while (at < buf.length) {
      const n = readSync(fd, buf, at, buf.length - at, at);
      if (!n) break;
      at += n;
    }
    if (at !== st.size) throw new Error('Trust service file changed while reading');
    return new TextDecoder('utf-8', { fatal: true }).decode(buf.subarray(0, at));
  } finally { closeSync(fd); }
}

export const trustPath = z.string().max(4096).refine(isAbsolute);
export const servicePort = z.number().int().min(1024).max(65535);
export const serviceTls = z.object({ certFile: trustPath, keyFile: trustPath }).strict();
export const localEndpoint = z.object({ port: servicePort, caFile: trustPath, tokenFile: trustPath }).strict();
export type LocalEndpoint = z.infer<typeof localEndpoint>;
export const serverLimits = { headersTimeout: 2500, requestTimeout: 5000, connectionsCheckingInterval: 1000, maxHeaderSize: 4096 };
export function tlsOptions(files: z.infer<typeof serviceTls>) {
  return { cert: protectedText(files.certFile, 16384, false), key: protectedText(files.keyFile, 16384, true), minVersion: 'TLSv1.3' as const,
    maxVersion: 'TLSv1.3' as const, handshakeTimeout: 3000 };
}
export function bearerMatches(header: string | undefined, digest: string) {
  return typeof header === 'string' && /^Bearer [A-Za-z0-9_-]{43}$/.test(header) &&
    timingSafeEqual(createHash('sha256').update(header.slice(7)).digest(), Buffer.from(digest, 'hex'));
}
export class TrustHttpError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}
export async function boundedBody(req: IncomingMessage, max: number): Promise<unknown> {
  const n = req.headers['content-length'];
  if (req.headers['content-type'] !== 'application/json' || req.headers['transfer-encoding'] ||
      typeof n !== 'string' || !/^[1-9][0-9]{0,7}$/.test(n)) throw new TrustHttpError(400, 'InvalidInput');
  if (Number(n) > max) throw new TrustHttpError(413, 'InputTooLarge');
  const parts: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > Number(n)) throw new TrustHttpError(413, 'InputTooLarge');
    parts.push(chunk);
  }
  try {
    if (size !== Number(n)) throw new Error('Incomplete body');
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts)));
  } catch { throw new TrustHttpError(400, 'InvalidInput'); }
}
export function trustResponse(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', Connection: 'close' });
  res.end(JSON.stringify(data));
}
export async function listenLocal(server: Server, port: number) {
  server.maxConnections = 8;
  server.maxRequestsPerSocket = 1;
  server.setTimeout(5000, socket => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host: '127.0.0.1', port, exclusive: true }, () => { server.off('error', reject); resolve(); });
  });
  return server;
}
/** Dedicated endpoint certificate trust, hostname verification, no redirects and an absolute elapsed deadline. */
export function bindTrustRequest(ep: LocalEndpoint) {
  const token = protectedText(ep.tokenFile, 128, true).trimEnd();
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new Error('Invalid service credential');
  const cert = new X509Certificate(protectedText(ep.caFile, 16384, false));
  const port = ep.port;
  const call = (path: string, max: number, body?: unknown, expectedStatus = 200): Promise<unknown> => {
    const data = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    if (data && data.length > max) throw new Error('Oversized service request');
    return new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, path, method: data ? 'POST' : 'GET',
        ca: cert.toString(), checkServerIdentity: (host, peer) => checkServerIdentity(host, peer) ??
          (peer.raw.equals(cert.raw) ? undefined : new Error('Trust endpoint certificate pin mismatch')), rejectUnauthorized: true, minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3',
        agent: false, signal: AbortSignal.timeout(4500), maxHeaderSize: 4096,
        headers: { authorization: 'Bearer ' + token, connection: 'close',
          ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {}) },
      }, res => {
        res.once('error', reject);
        if (res.statusCode !== expectedStatus || res.headers['content-type'] !== 'application/json') {
          res.destroy(); return reject(new Error('Trust endpoint refused request'));
        }
        const parts: Buffer[] = [];
        let size = 0;
        res.on('data', (b: Buffer) => {
          size += b.length;
          if (size > max) { res.destroy(); reject(new Error('Oversized trust response')); } else parts.push(b);
        });
        res.on('end', () => {
          try { resolve(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts)))); }
          catch { reject(new Error('Invalid trust response')); }
        });
      });
      req.once('error', reject);
      req.end(data);
    });
  };
  return Object.freeze({ port, get certificateFingerprint() { return cert.fingerprint256; },
    get credentialDigest() { return createHash('sha256').update(token).digest('hex'); }, call });
}

export function trustRequest(ep: LocalEndpoint, path: string, max: number, body?: unknown, expectedStatus = 200): Promise<unknown> {
  return bindTrustRequest(ep).call(path, max, body, expectedStatus);
}
