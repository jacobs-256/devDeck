import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_REGISTRY_URL,
  LEGACY_OFFICIAL_REGISTRY_URLS,
  OFFICIAL_REGISTRY_PUBLIC_KEY,
  planOfficialRegistry,
} from './official-registry';

describe('official registry trust root', () => {
  it('pins the published Ed25519 key, not the SPKI wrapper', () => {
    const raw = Buffer.from(OFFICIAL_REGISTRY_PUBLIC_KEY, 'base64');
    expect(raw).toHaveLength(32);
    expect(createHash('sha256').update(raw).digest('hex').slice(0, 16)).toBe('d2857b412aec8d27');
  });

  it('adds the official source with a signature requirement when it is missing', () => {
    expect(planOfficialRegistry([])).toEqual({ removeIds: [], upsert: true });
  });

  it('refreshes an official source that was seeded without a public key', () => {
    const plan = planOfficialRegistry([
      {
        id: 'github-com',
        url: DEFAULT_REGISTRY_URL,
        publicKey: undefined,
        requireSignature: false,
      },
    ]);
    expect(plan).toEqual({ removeIds: [], upsert: true });
  });

  it('leaves a correctly pinned official source alone', () => {
    const plan = planOfficialRegistry([
      {
        id: 'github-com',
        url: DEFAULT_REGISTRY_URL,
        publicKey: OFFICIAL_REGISTRY_PUBLIC_KEY,
        requireSignature: true,
      },
      {
        id: 'localhost',
        url: 'http://127.0.0.1:8765/registry.json',
        requireSignature: false,
      },
    ]);
    expect(plan).toEqual({ removeIds: [], upsert: false });
  });

  it('drops legacy official URLs and still pins the current registry', () => {
    const [toolboxUrl, , devdeckUrl] = LEGACY_OFFICIAL_REGISTRY_URLS;
    if (toolboxUrl === undefined || devdeckUrl === undefined) {
      throw new Error('expected legacy official registry URLs');
    }
    const plan = planOfficialRegistry([
      { id: 'old-toolbox', url: toolboxUrl },
      { id: 'old-devdeck', url: devdeckUrl },
    ]);
    expect(plan.removeIds).toEqual(['old-toolbox', 'old-devdeck']);
    expect(plan.upsert).toBe(true);
  });
});
