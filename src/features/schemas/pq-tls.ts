/**
 * Config schema of the `pq-tls` feature module (13.0: split from the module so validating a config never
 * evaluates the module itself).
 *
 * @module features/schemas/pq-tls
 */

import { z } from 'zod';
import { CLASSICAL_TLS_GROUPS, HYBRID_TLS_GROUPS } from '../../security/algorithms.js';

const runtimePolicyIdentifier = z.string().min(1).max(256)
  .regex(/^[^\u0000-\u001f\u007f]+$/, 'must not contain control characters')
  .regex(/^\S(?:.*\S)?$/, 'must not begin or end with whitespace');

const runtimePolicyUpstream = runtimePolicyIdentifier.regex(/^[^*?\[\]]+$/, 'must be an exact upstream ID, not a glob');
const runtimePolicyTransport = z.enum(['streamable-http', 'sse', 'websocket']);
const runtimePolicySelector = z.union([
  z.strictObject({ upstream: runtimePolicyUpstream, transport: runtimePolicyTransport.optional() }),
  z.strictObject({ transport: runtimePolicyTransport }),
]);
const runtimePolicyProfile = z.enum(['classic', 'hybrid-preferred', 'hybrid-required']);
const runtimePolicyGroups = [...HYBRID_TLS_GROUPS, ...CLASSICAL_TLS_GROUPS] as const;
const runtimePolicyFields = {
  id: runtimePolicyIdentifier.refine((id) => !id.startsWith("@"), "reserved policy ID prefix"),
  version: z.number().int().min(1),
  allowedTlsGroups: z.array(z.enum(runtimePolicyGroups)).min(1).max(runtimePolicyGroups.length).optional(),
  approvedProviders: z.array(z.literal('openssl')).length(1).optional(),
  allowedPeerIdentities: z.array(runtimePolicyIdentifier.regex(/^[^*]+$/, 'must be an exact peer identity'))
    .min(1).max(64).optional(),
  requireVerifiedPeer: z.boolean().optional(),
  minRsaBits: z.number().int().min(1024).optional(),
  maxCertificateValidityDays: z.number().int().min(1).optional(),
  rejectSha1: z.boolean().optional(),
};
const runtimePolicyLayer = z.union([
  z.strictObject({ ...runtimePolicyFields, profile: runtimePolicyProfile, selector: z.strictObject({}).optional() }),
  z.strictObject({ ...runtimePolicyFields, profile: runtimePolicyProfile.optional(), selector: runtimePolicySelector }),
]);

/** Runtime policy is limited to selectors the local MCP upstream adapter can authenticate. */
export const RuntimePqTlsPolicySchema = z.strictObject({
  layers: z.array(runtimePolicyLayer).min(1).max(64).superRefine((layers, ctx) => {
    const ids = new Set<string>();
    let globals = 0;
    for (const [index, layer] of layers.entries()) {
      if (layer.selector === undefined || Object.keys(layer.selector).length === 0) globals++;
      if (ids.has(layer.id)) ctx.addIssue({ code: 'custom', path: [index, 'id'], message: 'Duplicate runtime policy ID' });
      ids.add(layer.id);
    }
    if (globals !== 1) ctx.addIssue({ code: 'custom', message: 'Exactly one global runtime policy layer is required' });
  }),
});

export const PqTlsSchema = z
  .object({
    mode: z.enum(['off', 'prefer', 'require']).default('prefer'),
    runtimePolicy: RuntimePqTlsPolicySchema.optional(),
    groups: z.array(z.enum(HYBRID_TLS_GROUPS)).min(1).default(['X25519MLKEM768']),
    classicalGroups: z.array(z.enum(CLASSICAL_TLS_GROUPS)).default(['X25519', 'P-256']),
    servers: z.array(z.string().min(1)).default(['*']),
    certificatePolicy: z
      .object({
        minRsaBits: z.number().int().min(1024).default(3072),
        allowedKeyTypes: z.array(z.enum(['ec', 'ed25519', 'ed448', 'rsa', 'rsa-pss', 'ml-dsa'])).default(['ec', 'ed25519', 'ed448', 'rsa', 'rsa-pss', 'ml-dsa']),
        maxValidityDays: z.number().int().min(1).optional(),
        rejectSha1: z.boolean().default(true),
      })
      .strict()
      .prefault({}),
  })
  .strict();
export type PqTlsConfig = z.input<typeof PqTlsSchema>;
