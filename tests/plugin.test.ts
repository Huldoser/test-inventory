import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { git, repository, runCli } from './git.ts';

const root = path.resolve(import.meta.dirname, '..');
const read = (file: string) => readFileSync(path.join(root, file), 'utf8');
const plugin = JSON.parse(read('.claude-plugin/plugin.json')) as Record<string, string>;
const marketplace = JSON.parse(read('.claude-plugin/marketplace.json')) as {
  name: string;
  plugins: { name: string; source: string }[];
};
const skill = read('skills/test-inventory/SKILL.md');

describe('the Claude Code plugin', () => {
  it('is listed by the marketplace in the same repository, under the names the docs install', () => {
    expect(marketplace.plugins.map(({ name, source }) => [name, source])).toEqual([[plugin.name, './']]);
    const { license } = JSON.parse(read('package.json')) as { license: string };
    expect(plugin.license).toBe(license);
    for (const page of ['README.md', 'docs/guide/agents.md']) {
      expect(read(page)).toContain(`plugin install ${plugin.name}@${marketplace.name}\n`);
    }
  });

  it('has a skill in a folder with its name, described in the length agents read', () => {
    expect(readdirSync(path.join(root, 'skills'))).toEqual(['test-inventory']);
    const [, frontmatter] = skill.split('---\n');
    const fields = new Map(frontmatter.split('\n').map((line) => line.split(/: (.*)/, 2) as [string, string]));
    expect(fields.get('name')).toBe('test-inventory');
    const description = fields.get('description') as string;
    expect(description.length).toBeGreaterThan(100);
    expect(description.length).toBeLessThanOrEqual(1024);
  });
});

describe('the commands in the skill', () => {
  const commands = [...skill.matchAll(/npx test-inventory( [^`\n]*)`/g)].map(([, args]) =>
    [...args.matchAll(/"([^"]*)"|\S+/g)].map(([word, quoted]) => quoted || word),
  );

  it.each(commands.map((args) => [args.join(' '), args] as const))('work: test-inventory %s', async (_, args) => {
    const cwd = repository({
      'package.json': '{"devDependencies":{"@playwright/test":"1.65.0"}}',
      'playwright.config.ts': "export default { testDir: 'tests' };\n",
      'tests/orders.spec.ts':
        "import { expect, test } from '@playwright/test';\ntest('fills a limit order', async ({ page }) => {\n  await expect(page).toHaveTitle('Orders');\n});\n",
    });
    git(cwd, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    const { code, stderr } = await runCli(args, cwd, { input: 'tests/orders.spec.ts\n' });
    expect([code, stderr]).toEqual([0, '']);
  });

  it('are found in the text', () => {
    expect(commands.length).toBeGreaterThan(8);
  });
});
