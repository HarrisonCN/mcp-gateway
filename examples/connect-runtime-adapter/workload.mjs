#!/usr/bin/env node
// Run from a built Sigilrail checkout. The private key never leaves this process.
import { resolve } from 'node:path';
import { parseHybridPrivateKey } from '../../dist/security/pq-documents.js';
import { hybridSign } from '../../dist/security/pq.js';
import { protectedText } from '../../dist/security/trust-service-io.js';
import { workloadArgumentsDigest, workloadProofBytes } from '../../dist/security/workload-proof.js';

const [gateway, workload, audience, destination, keyFile, sku] = process.argv.slice(2);
if (!gateway || !workload || !audience || !destination || !keyFile || !/^[A-Za-z0-9_-]{1,48}$/.test(sku ?? '')) {
  throw new Error('Usage: workload.mjs GATEWAY_ORIGIN WORKLOAD AUDIENCE CONNECT_URL PRIVATE_KEY_FILE SKU');
}
const endpoint = new URL(gateway);
if (endpoint.protocol !== 'http:' || endpoint.hostname !== '127.0.0.1' || endpoint.origin !== gateway) {
  throw new Error('Use the exact loopback Gateway origin');
}
const root = endpoint.origin + '/api/v1/workload/api-upstreams';
async function post(operation, body) {
  const response = await fetch(root + '/' + operation, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(6000),
  });
  if (!response.ok) throw new Error('Gateway refused ' + operation + ' (' + response.status + ')');
  return response.json();
}
const args = { sku };
const digest = workloadArgumentsDigest(args);
const challenge = await post('challenge', { workload, argumentsDigest: digest });
if (challenge.format !== 1 || challenge.audience !== audience || challenge.workload !== workload ||
    challenge.target !== destination || challenge.argumentsDigest !== digest || challenge.method !== 'POST' ||
    challenge.purpose !== 'workload-identity' || challenge.algorithm !== 'ed25519+ml-dsa-65' || challenge.expiresAt <= Date.now()) {
  throw new Error('Unexpected workload challenge');
}
const { privateKey } = parseHybridPrivateKey(JSON.parse(protectedText(resolve(keyFile), 16384, true)), 'native');
const signature = hybridSign(privateKey, workloadProofBytes(challenge), 'native');
console.log(JSON.stringify(await post('call', { nonce: challenge.nonce, arguments: args, signature })));
