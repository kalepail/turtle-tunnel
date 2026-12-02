// =============================================================================
// TERRAPIN TUNNEL — VERIFIED RANKED SEED BANK
// Canonical list of the 14 Summit-Clear verified seeds (matches public/seeds.json).
// =============================================================================

export const VERIFIED_SEED_LIST = [
  'TERRAPIN-01',
  'TERRAPIN-02',
  'TERRAPIN-03',
  'TERRAPIN-04',
  'TERRAPIN-05',
  'TERRAPIN-08',
  'TERRAPIN-09',
  'TERRAPIN-12',
  'TERRAPIN-14',
  'TERRAPIN-15',
  'TERRAPIN-21',
  'TERRAPIN-28',
  'TERRAPIN-31',
  'TERRAPIN-35',
] as const;

export const VERIFIED_SEED_SET: ReadonlySet<string> = new Set<string>(VERIFIED_SEED_LIST);

export function isVerifiedRankedSeed(seed: string): boolean {
  return VERIFIED_SEED_SET.has(seed.trim().toUpperCase());
}
