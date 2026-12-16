import type { InventoryDiff, TestChange, WorkspaceDiff } from './diff.ts';

/** Escapes project text so titles cannot become markup, links or extra table rows. */
function cell(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('|', '&#124;')
    .replaceAll('`', '&#96;')
    .replaceAll('*', '&#42;')
    .replaceAll('_', '&#95;')
    .replaceAll('[', '&#91;')
    .replaceAll(']', '&#93;')
    .replaceAll('\\', '&#92;')
    .replaceAll(/\r?\n|\r/g, ' ');
}

function tableLines(changes: readonly TestChange[]): string[] {
  if (changes.length === 0) return [];
  const lines = ['', '| Changes | Before | After | Match |', '| --- | --- | --- | --- |'];
  for (const change of changes) {
    const show = (test: typeof change.before) =>
      test === null ? '' : cell(`${test.relativeFilePath}:${test.lineStart} ${test.fullName}`);
    lines.push(
      `| ${change.kinds.join(', ')} | ${show(change.before)} | ${show(change.after)} | ${change.match ?? ''} |`,
    );
  }
  return lines;
}

/** A report ready to save as Markdown or use as the body of a pull request comment. */
export function formatDiffMarkdown(diff: InventoryDiff | WorkspaceDiff): string {
  if ('diffs' in diff) {
    const runners = diff.frameworks.length > 0 ? diff.frameworks.join(', ') : 'no runners';
    const lines = [
      `Test inventory diff (${runners}): ${diff.summary.added} added, ${diff.summary.removed} removed, ${diff.summary.changed} changed, ${diff.summary.unchanged} unchanged.`,
      ...diff.warnings.map((warning) => `\n${cell(warning)}`),
    ];
    for (const entry of diff.diffs) {
      if (entry.changes.length === 0) continue;
      lines.push(
        '',
        `## ${entry.framework}`,
        '',
        `${entry.summary.added} added, ${entry.summary.removed} removed, ${entry.summary.changed} changed, ${entry.summary.unchanged} unchanged.`,
        ...tableLines(entry.changes),
      );
    }
    return `${lines.join('\n')}\n`;
  }
  const lines = [
    `Test inventory diff: ${diff.summary.added} added, ${diff.summary.removed} removed, ${diff.summary.changed} changed, ${diff.summary.unchanged} unchanged.`,
    ...diff.warnings.map((warning) => `\n${cell(warning)}`),
    ...tableLines(diff.changes),
  ];
  return `${lines.join('\n')}\n`;
}
