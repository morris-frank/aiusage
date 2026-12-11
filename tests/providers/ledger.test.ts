import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { keepPlatformHistory } from '../../src/providers/ledger.js';
import { providerResult, usageRecord } from '../helpers/records.js';

const day = (d: string) => ({ bucketStart: `${d}T00:00:00.000Z`, bucketEnd: `${d}T23:59:59.999Z` });
const window = { start: '2026-01-01T00:00:00.000Z', end: '2027-01-01T00:00:00.000Z' };

describe('keepPlatformHistory', () => {
  it('keeps days the platform forgot, and lets a re-fetch supersede the days it still reports', async () => {
    const path = join(await mkdtemp(join(tmpdir(), 'aiusage-ledger-')), 'ledger.json');
    const first = providerResult('openrouter', [
      usageRecord({ provider: 'openrouter', ...day('2026-11-01'), requests: 1 }),
      usageRecord({ provider: 'openrouter', ...day('2026-11-20'), requests: 1 }),
    ]);
    await keepPlatformHistory(path, first, '2026-10-20T00:00:00.000Z', window);

    // A month later 2026-11-01 is past the lookback; 2026-11-20 is restated.
    const second = providerResult('openrouter', [
      usageRecord({ provider: 'openrouter', ...day('2026-11-20'), requests: 5 }),
    ]);
    const diagnostics = await keepPlatformHistory(path, second, '2026-11-10T00:00:00.000Z', window);

    const days = (records: { bucketStart: string; requests: number | null }[]) =>
      records.map((r) => [r.bucketStart.slice(0, 10), r.requests]).sort();
    expect(days(second.records)).toEqual([
      ['2026-11-01', 1],
      ['2026-11-20', 5],
    ]);
    expect(diagnostics.map((d) => d.code)).toEqual(['platform-ledger-used']);
    const stored = JSON.parse(await readFile(path, 'utf8')).platform;
    expect(days(stored)).toEqual([
      ['2026-11-01', 1],
      ['2026-11-20', 5],
    ]);
  });
});
