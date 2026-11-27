import { expect, it } from 'vitest';
import { matchTitle } from '../scripts/match-title.ts';

it('compares substitutions in table and loop titles without consuming literal punctuation', () => {
  const matches = matchTitle('fills $order.venue at %s [%d]', true, false);
  expect(matches('fills LSE at noon [3]')).toBe(true);
  expect(matches('fills LSE at noon (3)')).toBe(false);
  const loop = matchTitle('risk > `rejects ${side} trades`', false, true);
  expect(loop('risk > rejects short trades')).toBe(true);
  expect(loop('risk > rejects short trades late')).toBe(false);
});

it('requires separate occurrences for overlapping prefix, middle and suffix literals', () => {
  const matches = matchTitle('bid%sbid%sbid', true, false);
  expect(matches('bidbid')).toBe(false);
  expect(matches('bidbidbid')).toBe(true);
  expect(matchTitle('%s%d', true, false)('')).toBe(true);
  expect(matchTitle('opens $market', false, false)('opens NYSE')).toBe(false);
});
