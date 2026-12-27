import { describe, expect, it } from 'vitest';
import { editJsonc } from '../src/jsonc-edit.ts';
import { parseJsonc } from '../src/resolve.ts';

type Settings = Record<string, unknown>;

const TEXT = `// The desk's settings
{
  "limits": { "AAPL": 100, /* shares */ "MSFT": 50 },
  "venues": ["XNAS", "XNYS"], // in order
  "fees": [],
  "alerts": {},
  "open": true,
}
`;

function edit(change: (settings: Settings) => Settings): string {
  const before = parseJsonc(TEXT) as Settings;
  const after = change(structuredClone(before));
  const text = editJsonc(TEXT, before, after);
  expect(parseJsonc(text)).toEqual(after);
  return text;
}

describe('editJsonc', () => {
  it('returns the same text when nothing changes', () => {
    expect(edit((settings) => settings)).toBe(TEXT);
  });

  it('adds keys and items after the others, and keeps every comment', () => {
    const text = edit(({ venues, limits, ...rest }) => ({
      ...rest,
      limits: { ...(limits as Settings), TSLA: 10 },
      venues: [...(venues as string[]), 'BATS', { name: 'IEX' }],
      hours: { from: 9.5 },
    }));
    expect(text).toBe(`// The desk's settings
{
  "limits": { "AAPL": 100, /* shares */ "MSFT": 50,
    "TSLA": 10 },
  "venues": ["XNAS", "XNYS",
    "BATS",
    {
      "name": "IEX"
    }], // in order
  "fees": [],
  "alerts": {},
  "open": true,
  "hours": {
    "from": 9.5
  },
}
`);
  });

  it('writes a value anew when it is empty, of another kind, or a list that changed inside', () => {
    const text = edit((settings) => ({
      ...settings,
      limits: 'none',
      venues: ['XNYS'],
      fees: [0.35],
      alerts: { fills: true },
      open: [],
    }));
    expect(text).toContain('// in order');
    expect(edit((settings) => ({ ...settings, venues: null, open: false }))).toContain('/* shares */');
  });
});
