import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

/**
 * The OpenRouter credential family. A provisioning key is scoped to one
 * workspace, so an org with several workspaces has several keys — and getting
 * that list wrong either loses a workspace or counts one twice.
 */
describe('OpenRouter credentials', () => {
  it('reads workspaces through the Analytics API unless told to use /activity, and rejects anything else', () => {
    const key = { OPENROUTER_MANAGEMENT_KEY: 'sk-or-v1-management' };
    expect(loadConfig(key).credentials.openrouter?.source).toBe('analytics');
    expect(
      loadConfig({ ...key, AIUSAGE_OPENROUTER_SOURCE: 'Activity' }).credentials.openrouter?.source,
    ).toBe('activity');
    expect(() => loadConfig({ ...key, AIUSAGE_OPENROUTER_SOURCE: 'both' })).toThrow(
      /AIUSAGE_OPENROUTER_SOURCE/,
    );
  });

  it('is absent, not empty, when nothing is set', () => {
    expect(loadConfig({}).credentials.openrouter).toBeNull();
  });

  it('reads a management key and an inference key as two credentials', () => {
    const { credentials } = loadConfig({
      OPENROUTER_API_KEY: 'sk-or-v1-inference',
      OPENROUTER_MANAGEMENT_KEY: 'sk-or-v1-management',
    });
    expect(credentials.openrouter?.keys).toEqual([
      {
        label: 'inference',
        secret: 'sk-or-v1-inference',
        declaredKind: 'inference',
        labelled: false,
      },
      {
        label: 'management',
        secret: 'sk-or-v1-management',
        declaredKind: 'management',
        labelled: false,
      },
    ]);
  });

  it('takes one labelled management key per workspace', () => {
    const { credentials } = loadConfig({
      OPENROUTER_MANAGEMENT_KEY_ACME: 'sk-or-v1-acme',
      OPENROUTER_MANAGEMENT_KEY_BETA_LABS: 'sk-or-v1-beta',
    });
    expect(credentials.openrouter?.keys.map((key) => [key.label, key.labelled])).toEqual([
      ['acme', true],
      ['beta_labs', true],
    ]);
  });

  it('accepts OpenRouter’s own name for a management key', () => {
    const { credentials } = loadConfig({ OPENROUTER_PROVISIONING_KEY: 'sk-or-v1-prov' });
    expect(credentials.openrouter?.keys[0]?.declaredKind).toBe('management');
  });

  it('splits a comma- or space-separated list into separate keys', () => {
    const { credentials } = loadConfig({
      OPENROUTER_MANAGEMENT_KEY: 'sk-or-v1-one, sk-or-v1-two',
    });
    expect(credentials.openrouter?.keys.map((key) => [key.label, key.secret])).toEqual([
      ['management-1', 'sk-or-v1-one'],
      ['management-2', 'sk-or-v1-two'],
    ]);
  });

  it('counts the same key set twice as one key', () => {
    const { credentials } = loadConfig({
      OPENROUTER_API_KEY: 'sk-or-v1-same',
      OPENROUTER_MANAGEMENT_KEY: 'sk-or-v1-same',
    });
    expect(credentials.openrouter?.keys).toHaveLength(1);
  });

  it('lists every key as a secret to redact', () => {
    const config = loadConfig({
      OPENROUTER_MANAGEMENT_KEY_ACME: 'sk-or-v1-acme',
      OPENROUTER_API_KEY: 'sk-or-v1-inference',
    });
    expect(config.secrets).toContain('sk-or-v1-acme');
    expect(config.secrets).toContain('sk-or-v1-inference');
  });
});

/** An OpenAI admin key is scoped to one organization, so two orgs are two keys. */
describe('OpenAI credentials', () => {
  it('takes one labelled admin key per organization, and the same key once', () => {
    const config = loadConfig({
      OPENAI_ADMIN_KEY_SOILYTIX: 'sk-admin-work',
      OPENAI_ADMIN_KEY_PERSONAL: 'sk-admin-home',
      OPENAI_ADMIN_KEY: 'sk-admin-home',
    });
    expect(config.credentials.openai?.keys.map((key) => key.label)).toEqual([
      'default',
      'soilytix',
    ]);
    expect(config.secrets).toEqual(expect.arrayContaining(['sk-admin-work', 'sk-admin-home']));
  });

  it('sends OPENAI_ORG_ID only with the bare key, since another org would refuse it', () => {
    const { credentials } = loadConfig({
      OPENAI_ADMIN_KEY: 'sk-admin-a',
      OPENAI_ADMIN_KEY_B: 'sk-admin-b',
      OPENAI_ORG_ID: 'org-a',
    });
    expect(credentials.openai?.keys.map((key) => key.orgId)).toEqual(['org-a', null]);
  });
});

describe('local source configuration', () => {
  it('discovers ccusage by default', () => {
    expect(loadConfig({}).ccusageCommand).toBeNull();
  });

  it('takes an explicit command as an argv, not a shell line', () => {
    expect(loadConfig({ AIUSAGE_CCUSAGE_CMD: 'bunx ccusage@latest' }).ccusageCommand).toEqual([
      'bunx',
      'ccusage@latest',
    ]);
  });

  it('gives the subprocess a budget of its own, not the per-request HTTP one', () => {
    expect(loadConfig({ AIUSAGE_TIMEOUT_MS: '5000' }).ccusageTimeoutMs).toBe(120_000);
    expect(loadConfig({ AIUSAGE_CCUSAGE_TIMEOUT_MS: '300000' }).ccusageTimeoutMs).toBe(300_000);
  });

  it('reads which local agents a platform bills, and refuses a platform it does not know', () => {
    expect(
      loadConfig({ AIUSAGE_LOCAL_BILLED_VIA: 'pi:openrouter:pie, aider:anthropic' }).localBilledVia,
    ).toEqual(
      new Map([
        ['pi', { platform: 'openrouter', apiKeyName: 'pie' }],
        ['aider', { platform: 'anthropic', apiKeyName: null }],
      ]),
    );
    // A typo must not quietly keep the double count it was meant to remove.
    expect(() => loadConfig({ AIUSAGE_LOCAL_BILLED_VIA: 'pi:open-router' })).toThrow(
      /AIUSAGE_LOCAL_BILLED_VIA/,
    );
  });

  it('reads how each agent is actually paid for, and refuses a plan without its fee', () => {
    expect(
      loadConfig({
        AIUSAGE_BILLING: 'openrouter:metered, anthropic:credits, claude:subscription:160',
      }).billing,
    ).toEqual(
      new Map([
        ['openrouter', { kind: 'metered' }],
        ['anthropic', { kind: 'credits' }],
        ['claude', { kind: 'subscription', monthlyUsd: 160 }],
      ]),
    );
    // A fee is a stated number; a missing one must not become a free plan.
    expect(() => loadConfig({ AIUSAGE_BILLING: 'codex:subscription' })).toThrow(/AIUSAGE_BILLING/);
  });
});
