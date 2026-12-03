import { describe, expect, it } from 'vitest';
import {
  createTrustedCryptoScope, resolveCryptoPolicy, type CryptoPolicyLayer, type TrustedCryptoScope,
} from '../src/security/crypto-policy.js';

const globalClassic = { id: 'global', version: 1, profile: 'classic' } as const;

describe('Phase II crypto policy snapshots', () => {
  it('only lets more specific matching layers tighten a strict global policy', () => {
    const layers: CryptoPolicyLayer[] = [{
      id: 'strict', version: 8, profile: 'hybrid-required',
      allowedTlsGroups: ['X25519MLKEM768', 'SecP384r1MLKEM1024'],
      approvedProviders: ['openssl', 'external-tested'],
      allowedPeerIdentities: ['workload:a', 'workload:b'],
      requireVerifiedPeer: true,
      minRsaBits: 3072, maxCertificateValidityDays: 180, rejectSha1: true,
    }, {
      id: 'payments', version: 2, selector: { tenant: 'payments' }, profile: 'classic',
      allowedTlsGroups: ['X25519MLKEM768', 'X25519'], approvedProviders: ['openssl', 'unrelated'],
      allowedPeerIdentities: ['workload:a', 'workload:z'],
      requireVerifiedPeer: false, requireMutualAuthentication: true,
      minRsaBits: 2048, maxCertificateValidityDays: 365, rejectSha1: false,
    }];
    const snapshot = resolveCryptoPolicy(layers, createTrustedCryptoScope({ tenant: 'payments' }), 42);
    expect(snapshot).toMatchObject({
      profile: 'hybrid-required', downgradePolicy: 'forbidden', configGeneration: 42,
      allowedTlsGroups: ['X25519MLKEM768'], approvedProviders: ['openssl'],
      allowedPeerIdentities: ['workload:a'], requireVerifiedPeer: true, requireMutualAuthentication: true,
      certificate: { minRsaBits: 3072, maxValidityDays: 180, rejectSha1: true },
    });
  });

  it('intersects equally specific selectors without an order-dependent winner', () => {
    const layers: CryptoPolicyLayer[] = [globalClassic, {
      id: 'tenant', version: 1, selector: { tenant: 'payments' },
      maxCertificateValidityDays: 60, allowedTlsGroups: ['prime256v1', 'X25519MLKEM768'],
    }, {
      id: 'upstream', version: 1, selector: { upstream: 'billing' }, profile: 'hybrid-preferred',
      minRsaBits: 3072, allowedTlsGroups: ['secp256r1', 'X25519MLKEM768'],
    }, {
      id: 'other-transport', version: 1, selector: { transport: 'wss', upstream: 'billing' },
      profile: 'hybrid-required',
    }];
    const a = resolveCryptoPolicy(layers, createTrustedCryptoScope({ tenant: 'payments', upstream: 'billing' }), 1);
    const b = resolveCryptoPolicy([...layers].reverse(), createTrustedCryptoScope({ upstream: 'billing', tenant: 'payments' }), 1);
    expect(a).toEqual(b);
    expect(a.layers.map(({ id }) => id)).toEqual(['global', 'tenant', 'upstream']);
    expect(a.allowedTlsGroups).toEqual(['P-256', 'X25519MLKEM768']);
    expect(a.downgradePolicy).toBe('approved-classical');
    expect(a.requireVerifiedPeer).toBe(true);
    expect(a.certificate).toEqual({ minRsaBits: 3072, maxValidityDays: 60, rejectSha1: false });
  });

  it('isolates snapshot fingerprints by scope, policy revisions and configuration generation', () => {
    const one = createTrustedCryptoScope({ tenant: 'one', operation: 'connect' });
    const two = createTrustedCryptoScope({ tenant: 'two', operation: 'connect' });
    const lookup = (scope: TrustedCryptoScope, generation: number, version: number) =>
      resolveCryptoPolicy([{ ...globalClassic, version }], scope, generation).fingerprint;
    const a = lookup(one, 3, 5);
    expect(a).toMatch(/^[a-f0-9]{64}$/);
    expect(new Set([a, lookup(two, 3, 5), lookup(one, 4, 5), lookup(one, 3, 6)]).size).toBe(4);
  });

  it('provides immutable snapshots detached from the input configuration and trusted IDs', () => {
    const sourceScope = { tenant: 'one' };
    const scope = createTrustedCryptoScope(sourceScope);
    const providers = ['openssl'];
    const selector = { tenant: 'one' };
    const snapshot = resolveCryptoPolicy([globalClassic, { id: 'one', version: 1, selector, approvedProviders: providers }], scope, 1);
    sourceScope.tenant = 'two';
    selector.tenant = 'two';
    providers.push('unapproved');
    expect(snapshot.scope).toEqual({ tenant: 'one' });
    expect(snapshot.layers[1]?.selector).toEqual({ tenant: 'one' });
    expect(snapshot.approvedProviders).toEqual(['openssl']);
    expect([snapshot, snapshot.scope, snapshot.layers, snapshot.layers[1], snapshot.layers[1]?.selector,
      snapshot.approvedProviders, snapshot.allowedTlsGroups, snapshot.certificate].every(Object.isFrozen)).toBe(true);
  });

  it('rejects disjoint sets instead of substituting a provider or peer', () => {
    const scope = createTrustedCryptoScope({ tenant: 'one' });
    const tenant = { id: 'one', version: 1, selector: { tenant: 'one' } };
    expect(() => resolveCryptoPolicy([{ ...globalClassic, approvedProviders: ['openssl'] }, {
      ...tenant, approvedProviders: ['unavailable'],
    }], scope, 1)).toThrow('No permitted provider');
    expect(() => resolveCryptoPolicy([{ ...globalClassic, allowedPeerIdentities: ['ops'] }, {
      ...tenant, allowedPeerIdentities: ['other'],
    }], scope, 1)).toThrow('No permitted peer identity');
  });

  it('does not replace a required hybrid group with a known classical or unregistered group', () => {
    const scope = createTrustedCryptoScope({});
    expect(() => resolveCryptoPolicy([{ ...globalClassic, profile: 'hybrid-required', allowedTlsGroups: ['X25519'] }],
      scope, 1)).toThrow('No permitted hybrid TLS group');
    expect(() => resolveCryptoPolicy([{ ...globalClassic, allowedTlsGroups: ['unregistered'] }],
      scope, 1)).toThrow('Unregistered TLS group');
  });

  it('rejects unknown profiles, absent global defaults and ambiguous policy IDs', () => {
    const scope = createTrustedCryptoScope({});
    expect(() => resolveCryptoPolicy([], scope, 1)).toThrow('Exactly one global profile');
    expect(() => resolveCryptoPolicy([globalClassic, globalClassic], scope, 1)).toThrow('Duplicate');
    expect(() => resolveCryptoPolicy([{ ...globalClassic, profile: 'unknown' } as unknown as CryptoPolicyLayer],
      scope, 1)).toThrow('Unknown crypto profile');
    expect(() => resolveCryptoPolicy([{ ...globalClassic, profile: 'pqc-native' }], scope, 1)).toThrow('not qualified');
  });

  it('uses only branded server-resolved input, exact nonempty identifiers and fixed scope dimensions', () => {
    expect(() => resolveCryptoPolicy([globalClassic], { values: {} } as unknown as TrustedCryptoScope, 1))
      .toThrow('Missing trusted crypto scope');
    expect(() => createTrustedCryptoScope({ tenant: '*' })).toThrow('exact identifier');
    expect(() => createTrustedCryptoScope({ tenant: '' })).toThrow('exact identifier');
    expect(() => createTrustedCryptoScope({ tenant: 'one', requestHeader: 'ignored' } as { tenant: string }))
      .toThrow('Unknown crypto scope key');
  });
});
