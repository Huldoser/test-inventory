import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { run } from '../src/cli.ts';
import {
  diffInventories,
  diffWorkspace,
  formatDiffSarif,
  formatSarif,
  scan,
  scanSource,
  type SarifLog,
} from '../src/index.ts';

const tempDirs: string[] = [];

function makeTempProject(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'ti-sarif-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop() as string, { recursive: true, force: true });
});

async function runCli(args: string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = '';
  let stderr = '';
  const stream = (target: 'stdout' | 'stderr') =>
    new Writable({
      write(chunk, _encoding, cb) {
        if (target === 'stdout') stdout += String(chunk);
        else stderr += String(chunk);
        cb();
      },
    });
  const code = await run(args, { stdout: stream('stdout'), stderr: stream('stderr'), cwd });
  return { code, stdout, stderr };
}

describe('formatSarif', () => {
  it('emits SARIF 2.1.0 findings for focused, vacuous, empty, assertionless, uncollected and broken files', async () => {
    const root = makeTempProject();
    mkdirSync(path.join(root, 'tests'), { recursive: true });
    writeFileSync(
      path.join(root, 'vitest.config.ts'),
      `export default { test: { include: ['tests/**/*.test.ts'] } };\n`,
    );
    writeFileSync(
      path.join(root, 'tests/orders.test.ts'),
      `
        import { expect, test } from 'vitest';
        test.only('submits focused limit order', () => {
          expect(1).toBe(1);
        });
        test('checks two vacuous prices', () => {
          expect(true).toBe(true);
          expect('AAPL').toBe('AAPL');
        });
        test('empty callback for margin check', () => {});
        test('computes tick size without asserting', () => {
          const tick = 0.01;
          return tick;
        });
        test.skip('skipped empty test is not flagged', () => {});
        test('healthy order check', () => {
          const filled = true;
          expect(filled).toBe(true);
        });
        test('unawaited async order check', async () => {
          expect(fetchQuote()).resolves.toBe(100);
          await new Promise((r) => setTimeout(r, 250));
        });
        test('two unawaited checks with mixed waits', async () => {
          expect(fetchQuote()).resolves.toBe(100);
          expect(cancelOrder()).rejects.toThrow();
          await new Promise((r) => setTimeout(r, 100));
          await new Promise((r) => setTimeout(r, dynamicDelay));
        });
        test('non-literal wait only', async () => {
          await new Promise((r) => setTimeout(r, dynamicDelay));
          expect(true).toBe(ready);
        });
      `,
    );
    writeFileSync(
      path.join(root, 'tests/orphan.spec.ts'),
      `import { expect, test } from 'vitest';\ntest('uncollected settlement spec', () => { expect(order).toBe(1); });\n`,
    );
    writeFileSync(path.join(root, 'tests/broken.test.ts'), `import { test } from 'vitest';\ntest('broken', () => {\n`);

    const inventory = await scan({
      root,
      framework: 'vitest',
      patterns: ['tests/*.ts'],
    });
    const sarif = formatSarif(inventory);
    expect(sarif.$schema).toBe('https://json.schemastore.org/sarif-2.1.0.json');
    expect(sarif.version).toBe('2.1.0');
    expect(sarif.runs).toHaveLength(1);
    const [runData] = sarif.runs;
    expect(runData.tool.driver.name).toBe('test-inventory');
    expect(runData.tool.driver.version).toBe(inventory.tool.version);

    const byRule = new Map<string, typeof runData.results>();
    for (const res of runData.results) {
      const list = byRule.get(res.ruleId) ?? [];
      list.push(res);
      byRule.set(res.ruleId, list);
    }

    expect(byRule.get('test-inventory/focused-test')).toHaveLength(1);
    expect(byRule.get('test-inventory/focused-test')?.[0].partialFingerprints).toBeDefined();
    expect(byRule.get('test-inventory/vacuous-assertion')).toHaveLength(2);
    expect(byRule.get('test-inventory/vacuous-assertion')?.[0].message.text).toContain('1 vacuous assertion ');
    expect(byRule.get('test-inventory/vacuous-assertion')?.[1].message.text).toContain('2 vacuous assertions ');
    expect(byRule.get('test-inventory/unawaited-assertion')).toHaveLength(2);
    expect(byRule.get('test-inventory/unawaited-assertion')?.[0].message.text).toContain(
      '1 unawaited async assertion:',
    );
    expect(byRule.get('test-inventory/unawaited-assertion')?.[1].message.text).toContain(
      '2 unawaited async assertions:',
    );
    expect(byRule.get('test-inventory/fixed-wait')).toHaveLength(3);
    expect(byRule.get('test-inventory/fixed-wait')?.[0].message.text).toContain('250ms of fixed waits:');
    expect(byRule.get('test-inventory/fixed-wait')?.[1].message.text).toContain('100ms plus non-literal fixed waits:');
    expect(byRule.get('test-inventory/fixed-wait')?.[2].message.text).toContain('non-literal fixed waits:');
    expect(byRule.get('test-inventory/empty-test')).toHaveLength(1);
    expect(byRule.get('test-inventory/no-assertions')).toHaveLength(1);
    expect(byRule.get('test-inventory/file-not-run')).toHaveLength(1);
    expect(byRule.get('test-inventory/file-not-run')?.[0].locations[0].physicalLocation.region).toBeUndefined();
    expect(byRule.get('test-inventory/scan-error')).toHaveLength(1);
    expect(byRule.get('test-inventory/scan-error')?.[0].locations[0].physicalLocation.region?.startLine).toBe(3);

    const cliRes = await runCli(
      ['tests/*.ts', '--root', root, '--framework', 'vitest', '--format', 'sarif', '--pretty'],
      root,
    );
    expect(cliRes.code).toBe(0);
    expect(cliRes.stderr).toBe('');
    const cliSarif = JSON.parse(cliRes.stdout) as SarifLog;
    expect(cliSarif).toEqual(sarif);
    expect(cliRes.stdout).toContain('\n  "version": "2.1.0"');

    const compactRes = await runCli(['tests/*.ts', '--root', root, '--framework', 'vitest', '--format', 'sarif'], root);
    expect(compactRes.code).toBe(0);
    expect(compactRes.stdout.split('\n')).toHaveLength(2);
    expect(JSON.parse(compactRes.stdout) as SarifLog).toEqual(sarif);

    const badFields = await runCli(
      ['tests/*.ts', '--root', root, '--framework', 'vitest', '--format', 'sarif', '--fields', 'fullName'],
      root,
    );
    expect(badFields.code).toBe(2);
    expect(badFields.stderr).toContain(
      '--fields picks keys of the JSON records, so it does not go with --format sarif.',
    );
  });
});

describe('formatDiffSarif', () => {
  it('emits SARIF 2.1.0 findings for diff regressions and ignores benign changes', async () => {
    const before = scanSource({
      framework: 'vitest',
      relativeFilePath: 'tests/orders.test.ts',
      code: `
        import { expect, test } from 'vitest';
        test('cancels open order', () => { expect(status).toBe('cancelled'); });
        test('validates stop price', () => { expect(price).toBe(100); });
        test('checks margin call', () => { expect(margin).toBe(50); });
        test('checks fee schedule', () => { expect(fee).toBe(0.5); });
        test('fills limit order', () => { expect(fill).toBe(10); });
        test('unchanged order', () => { expect(ok).toBe(1); });
        test('drops await on quote', async () => { await expect(fetchQuote()).resolves.toBe(10); });
        test('increases fixed wait', async () => { await new Promise((r) => setTimeout(r, 50)); expect(ok).toBe(1); });
        test('gains non-literal wait', async () => { expect(ok).toBe(1); });
      `,
    });
    const after = scanSource({
      framework: 'vitest',
      relativeFilePath: 'tests/orders.test.ts',
      code: `
        import { expect, test } from 'vitest';
        test.only('validates stop price', () => { expect(price).toBe(100); });
        test.skip('checks margin call', () => { expect(margin).toBe(50); });
        test.skip('checks fee schedule', () => { expect(fee).toBe(0.5); });
        test('fills limit order', () => { expect(fill).toBeDefined(); });
        test('unchanged order', () => { expect(ok).toBe(1); });
        test('drops await on quote', async () => { expect(fetchQuote()).resolves.toBe(10); });
        test('increases fixed wait', async () => { await new Promise((r) => setTimeout(r, 200)); expect(ok).toBe(1); });
        test('gains non-literal wait', async () => { await new Promise((r) => setTimeout(r, delay)); expect(ok).toBe(1); });
        test.only('added focused order test', () => { expect(true).toBe(true); });
        test('added two vacuous assertions', () => { expect(1).toBe(1); expect(2).toBe(2); });
        test('added unawaited and fixed wait', async () => { expect(fetchQuote()).resolves.toBe(1); await new Promise((r) => setTimeout(r, 150)); });
        test('added two unawaited assertions', async () => { expect(a()).resolves.toBe(1); expect(b()).rejects.toThrow(); });
        test('added empty test', () => {});
        test('added assertionless test', () => { const x = 1; return x; });
        test('added strong test', () => { expect(order.qty).toBe(5); });
      `,
    });
    // Add a reason to one skipped test to cover both with-reason and without-reason messages.
    const withReason = {
      ...after,
      tests: after.tests.map((test) =>
        test.title === 'checks margin call' ? { ...test, reason: 'Waiting on clearing house sandbox' } : test,
      ),
    };

    const diff = diffInventories(before, withReason);
    const sarif = formatDiffSarif(diff);
    expect(sarif.version).toBe('2.1.0');
    const rules = sarif.runs[0].results.map((r) => r.ruleId);
    expect(rules).toContain('test-inventory/diff-removed-test');
    expect(rules).toContain('test-inventory/diff-newly-focused');
    expect(rules).toContain('test-inventory/diff-newly-skipped');
    expect(rules).toContain('test-inventory/diff-assertions-weakened');
    expect(rules).toContain('test-inventory/diff-added-vacuous-assertion');
    expect(rules).toContain('test-inventory/diff-unawaited-assertion');
    expect(rules).toContain('test-inventory/diff-fixed-wait');
    expect(rules).toContain('test-inventory/diff-added-empty-test');
    expect(rules).toContain('test-inventory/diff-added-no-assertions');

    const skippedMessages = sarif.runs[0].results
      .filter((r) => r.ruleId === 'test-inventory/diff-newly-skipped')
      .map((r) => r.message.text);
    expect(skippedMessages.some((m) => m.includes('(Waiting on clearing house sandbox)'))).toBe(true);
    expect(skippedMessages.some((m) => m.endsWith('checks fee schedule'))).toBe(true);

    const vacuousMessages = sarif.runs[0].results
      .filter((r) => r.ruleId === 'test-inventory/diff-added-vacuous-assertion')
      .map((r) => r.message.text);
    expect(vacuousMessages.some((m) => m.includes('1 vacuous assertion:'))).toBe(true);
    expect(vacuousMessages.some((m) => m.includes('2 vacuous assertions:'))).toBe(true);

    const unawaitedMessages = sarif.runs[0].results
      .filter((r) => r.ruleId === 'test-inventory/diff-unawaited-assertion')
      .map((r) => r.message.text);
    expect(unawaitedMessages.some((m) => m.includes('1 unawaited async assertion:'))).toBe(true);
    expect(unawaitedMessages.some((m) => m.includes('2 unawaited async assertions:'))).toBe(true);
    expect(unawaitedMessages.some((m) => m.includes('introduced unawaited async assertions (0 -> 1)'))).toBe(true);

    const waitMessages = sarif.runs[0].results
      .filter((r) => r.ruleId === 'test-inventory/diff-fixed-wait')
      .map((r) => r.message.text);
    expect(waitMessages.some((m) => m.includes('150ms of fixed waits:'))).toBe(true);
    expect(waitMessages.some((m) => m.includes('200ms of fixed waits'))).toBe(true);
    expect(waitMessages.some((m) => m.includes('non-literal fixed waits'))).toBe(true);

    // Cross-version diffs with legacy null fixedWaits do not emit spurious modified wait findings.
    const legacyBefore = {
      ...before,
      tool: { ...before.tool, version: '0.12.0' },
      tests: before.tests.map((test) => ({ ...test, fixedWaits: null })),
    };
    const crossDiff = diffInventories(legacyBefore, withReason);
    const crossRules = formatDiffSarif(crossDiff).runs[0].results.filter(
      (r) => r.message.text.includes('increases fixed wait') || r.message.text.includes('drops await on quote'),
    );
    expect(crossRules).toEqual([]);

    const root = makeTempProject();
    writeFileSync(path.join(root, 'before.json'), JSON.stringify(before));
    writeFileSync(path.join(root, 'after.json'), JSON.stringify(withReason));
    const cliRes = await runCli(['diff', 'before.json', 'after.json', '--format', 'sarif', '--pretty'], root);
    expect(cliRes.code).toBe(0);
    expect(JSON.parse(cliRes.stdout) as SarifLog).toEqual(sarif);

    const wsBefore = {
      schemaVersion: 1 as const,
      tool: before.tool,
      frameworks: [before.framework],
      summary: before.summary,
      inventories: [before],
    };
    const wsAfter = {
      schemaVersion: 1 as const,
      tool: withReason.tool,
      frameworks: [withReason.framework],
      summary: withReason.summary,
      inventories: [withReason],
    };
    expect(formatDiffSarif(diffWorkspace(wsBefore, wsAfter))).toEqual(sarif);
  });
});
