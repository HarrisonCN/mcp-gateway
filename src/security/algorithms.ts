/** TLS named groups offered by gateway policy. OpenSSL implements the TLS key exchange. */
export const HYBRID_TLS_GROUPS = ['X25519MLKEM768', 'SecP256r1MLKEM768', 'SecP384r1MLKEM1024'] as const;
export const CLASSICAL_TLS_GROUPS = [
  'X25519', 'X448', 'P-256', 'P-384', 'P-521',
  'prime256v1', 'secp256r1', 'secp384r1', 'secp521r1',
  'ffdhe2048', 'ffdhe3072', 'ffdhe4096', 'ffdhe6144', 'ffdhe8192',
] as const;

export type HybridTlsGroup = (typeof HYBRID_TLS_GROUPS)[number];
export type ClassicalTlsGroup = (typeof CLASSICAL_TLS_GROUPS)[number];

export const ML_DSA_LEVELS = ['ml-dsa-44', 'ml-dsa-65', 'ml-dsa-87'] as const;
export type MlDsaLevel = (typeof ML_DSA_LEVELS)[number];

/** FIPS 204 Table 2 lengths in bytes. */
export const ML_DSA_LENGTHS = {
  'ml-dsa-44': { publicKey: 1312, signature: 2420 },
  'ml-dsa-65': { publicKey: 1952, signature: 3309 },
  'ml-dsa-87': { publicKey: 2592, signature: 4627 },
} as const satisfies Record<MlDsaLevel, { publicKey: number; signature: number }>;

export function tlsGroupName(name: string): string {
  const normalized = name.toLowerCase();
  switch (normalized) {
    case 'prime256v1':
    case 'secp256r1':
      return 'p-256';
    case 'secp384r1':
      return 'p-384';
    case 'secp521r1':
      return 'p-521';
    default:
      return normalized;
  }
}

export function tlsKeyExchange(group: string | null): 'hybrid' | 'classical' | 'unknown' {
  if (!group) return 'unknown';
  const name = tlsGroupName(group);
  if (HYBRID_TLS_GROUPS.some((g) => tlsGroupName(g) === name)) return 'hybrid';
  return CLASSICAL_TLS_GROUPS.some((g) => tlsGroupName(g) === name) ? 'classical' : 'unknown';
}
