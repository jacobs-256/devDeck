/**
 * Trust root for the built-in DevDeck Marketplace.
 *
 * Raw 32-byte Ed25519 public key, standard Base64 (not SPKI). keyId is the
 * first 16 hex chars of sha256(public key): d2857b412aec8d27. It matches
 * marketplace/.signing/public-key.spki.base64 and the signatures published at
 * the default registry URL.
 */
export const OFFICIAL_REGISTRY_PUBLIC_KEY = 'hxhTwqxDdBCnFnH4EmpYql0ikkUDgS60FLq1WdFQaME=';

export const DEFAULT_REGISTRY_URL =
  'https://github.com/jacobs-256/devDeck/releases/download/marketplace/registry.json';

/** Registry URLs shipped by older builds. Removed so release UIs are not stuck on a dead source. */
export const LEGACY_OFFICIAL_REGISTRY_URLS = [
  'https://github.com/XthingsJacobs/devToolBox/releases/download/marketplace/registry.json',
  'https://github.com/jacobs-256/devToolBox/releases/download/marketplace/registry.json',
  'https://github.com/XthingsJacobs/devDeck/releases/download/marketplace/registry.json',
];

export const OFFICIAL_REGISTRY_NAME = 'DevDeck Marketplace';

export interface OfficialRegistrySource {
  id: string;
  url: string;
  publicKey?: string | null;
  requireSignature?: boolean;
}

export interface OfficialRegistryPlan {
  /** Legacy official sources to delete before ensuring the current one. */
  removeIds: string[];
  /** Add the official source, or refresh its pinned key / require-signature flag. */
  upsert: boolean;
}

/**
 * Decide how to reconcile persisted registry sources with the embedded official trust root.
 *
 * Packages on the official registry are signed. A source without this public key
 * fails install with `signature_invalid` ("package is signed but the registry
 * source has no public key").
 */
export function planOfficialRegistry(sources: readonly OfficialRegistrySource[]): OfficialRegistryPlan {
  const removeIds = sources
    .filter((source) => LEGACY_OFFICIAL_REGISTRY_URLS.includes(source.url))
    .map((source) => source.id);
  const official = sources.find((source) => source.url === DEFAULT_REGISTRY_URL);
  const upsert =
    !official ||
    official.publicKey !== OFFICIAL_REGISTRY_PUBLIC_KEY ||
    official.requireSignature !== true;
  return { removeIds, upsert };
}
