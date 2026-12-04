import { attestFreshness, freshnessNonce } from './trust-freshness.js';
import { createServer } from 'node:https';
import { performance } from 'node:perf_hooks';
import { z } from 'zod';
import { parseHybridPrivateKey } from './pq-documents.js';
import { bearerMatches, boundedBody, listenLocal, protectedText, serverLimits, servicePort, serviceTls, tlsOptions,
  TrustHttpError, trustPath, trustResponse } from './trust-service-io.js';
import { digestHex, hash, witnessRoots } from './witness-v2.js';
import { initializeWitnessStorage, MAX_PUBLICATION, WitnessConflict, witnessTransaction } from './witness-log.js';

const config = z.object({ port: servicePort, tls: serviceTls, roots: witnessRoots, signingKeyFile: trustPath,
  db: trustPath, anchorDb: trustPath, submitTokenSha256: digestHex, readTokenSha256: digestHex }).strict();
function setup(path: string) {
  const c = config.parse(JSON.parse(protectedText(path, 32768, true)));
  const keys = parseHybridPrivateKey(JSON.parse(protectedText(c.signingKeyFile, 16384, true)), 'native');
  if (hash(keys.publicKey) !== hash(c.roots.publicKey) || c.submitTokenSha256 === c.readTokenSha256) {
    throw new Error('Invalid witness provisioning');
  }
  return { c, key: keys.privateKey };
}
export function initializeWitness(path: string) {
  const { c } = setup(path);
  initializeWitnessStorage(c);
  return { ok: true, minimumReceiptVersion: 2, witnessId: c.roots.witnessId, state: 'AwaitingTerminal' };
}
export async function startWitness(path: string) {
  const { c, key } = setup(path);
  witnessTransaction(c);
  let start = performance.now(), reads = 0, writes = 0, observations = 0;
  const server = createServer({ ...serverLimits, ...tlsOptions(c.tls) }, async (req, res) => {
    try {
      if (req.method === 'GET' && req.url === '/healthz') return trustResponse(res, 200, { ok: true });
      const write = req.method === 'POST' && req.url === '/v2/approve';
      const fresh = req.method === 'POST' && req.url === '/v2/freshness';
      const history = req.method === 'GET' && /^\/v2\/history\/[1-9][0-9]{0,2}$/.test(req.url ?? '');
      if (!write && !fresh && !history && !(req.method === 'GET' && req.url === '/v2/head')) throw new TrustHttpError(404, 'NotFound');
      if (!bearerMatches(req.headers.authorization, write ? c.submitTokenSha256 : c.readTokenSha256) &&
          !(!write && bearerMatches(req.headers.authorization, c.submitTokenSha256))) throw new TrustHttpError(401, 'Unauthorized');
      const now = performance.now();
      if (now - start >= 1000) { start = now; reads = 0; writes = 0; observations = 0; }
      if (write ? ++writes > 4 : fresh ? ++observations > 4 : ++reads > 12) throw new TrustHttpError(429, 'Busy');
      if (fresh) {
        const challenge = z.object({ nonce: freshnessNonce }).strict().safeParse(await boundedBody(req, 256));
        if (!challenge.success) throw new TrustHttpError(400, 'InvalidChallenge');
        const publication = witnessTransaction(c);
        if (!publication) throw new TrustHttpError(503, 'NoPublishedTrust');
        return trustResponse(res, 200, { publication, freshness: attestFreshness(publication, challenge.data.nonce, c.roots, key) });
      }
      const result = write ? witnessTransaction(c, { input: await boundedBody(req, MAX_PUBLICATION), key }) :
        witnessTransaction(c, undefined, history ? Number(req.url!.slice('/v2/history/'.length)) : undefined);
      trustResponse(res, 200, { publication: result ?? null });
    } catch (e) {
      if (!res.destroyed && !res.headersSent) trustResponse(res, e instanceof TrustHttpError ? e.status : e instanceof WitnessConflict ? 409 : 503,
        { problem: e instanceof TrustHttpError ? e.code : e instanceof WitnessConflict ? 'WitnessConflict' : 'WitnessUnavailable' });
    }
  });
  return listenLocal(server, c.port);
}
