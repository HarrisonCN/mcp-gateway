#!/usr/bin/env node
// Run from a built Sigilrail checkout. The private key never leaves this process.
import { resolve } from 'node:path';
import { parseHybridPrivateKey } from '../../dist/security/pq-documents.js';
import { hybridSign } from '../../dist/security/pq.js';
import { protectedText } from '../../dist/security/trust-service-io.js';
import { workloadArgumentsDigest, workloadProofBytes } from '../../dist/security/workload-proof.js';

const [gateway, workload, audience, destination, keyFile, input, protocol, descriptorDigest] = process.argv.slice(2);
if (!gateway || !workload || !audience || !destination || !keyFile || (protocol
    ? !['connect', 'graphql'].includes(protocol) || !/^[a-f0-9]{64}$/.test(descriptorDigest ?? '') || !input || Buffer.byteLength(input) > 8192
    : !/^[A-Za-z0-9_-]{1,48}$/.test(input ?? ''))) {
  throw new Error('Usage: workload.mjs GATEWAY_ORIGIN WORKLOAD AUDIENCE TARGET_URL PRIVATE_KEY_FILE [SKU | ARGS_JSON PROTOCOL DESCRIPTOR_DIGEST]');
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
const args = protocol ? JSON.parse(input) : { sku: input };
const digest = workloadArgumentsDigest(args);
if (!digest) throw new Error('Invalid bounded arguments');
const challenge = await post('challenge', { workload, argumentsDigest: digest });
const formatOK = protocol
  ? challenge.format === 2 && challenge.protocol === protocol && challenge.descriptorDigest === descriptorDigest
  : challenge.format === 1;
if (!formatOK || challenge.audience !== audience || challenge.workload !== workload ||
    challenge.target !== destination || challenge.argumentsDigest !== digest || challenge.method !== 'POST' ||
    challenge.purpose !== 'workload-identity' || challenge.algorithm !== 'ed25519+ml-dsa-65' || challenge.expiresAt <= Date.now()) {
  throw new Error('Unexpected workload challenge');
}
const { privateKey } = parseHybridPrivateKey(JSON.parse(protectedText(resolve(keyFile), 16384, true)), 'native');
const signature = hybridSign(privateKey, workloadProofBytes(challenge), 'native');
console.log(JSON.stringify(await post('call', { nonce: challenge.nonce, arguments: args, signature })));
