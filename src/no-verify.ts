/** Words a shell runs the command after them with. */
const BEFORE_A_COMMAND = new Set(
  '! { command do elif else env exec if nohup nice sudo then time until while'.split(' '),
);
/** Git's own options, before `commit`, that take the next word. */
const GIT_OPTIONS_WITH_VALUE = new Set(
  '-C -c --git-dir --work-tree --namespace --super-prefix --config-env --exec-path'.split(' '),
);
/** Options of `git commit` that take the next word; `-u` and `-S` only take one written without a space. */
const COMMIT_OPTIONS_WITH_VALUE = new Set(
  '--message --file --reuse-message --reedit-message --fixup --squash --author --date --template --cleanup --pathspec-from-file --trailer'.split(
    ' ',
  ),
);

/**
 * The commands of a shell line, each as its words without their quotes. Text between quotes, in a comment or in a here
 * document, as a commit message may be written, is not read as commands.
 */
function shellCommands(line: string): string[][] {
  const text = line
    .replace(/\\\r?\n/g, '')
    .replace(/(?<!<)<<-?[ \t]*(['"]?)([\w.-]+)\1([^\n]*)\n(?:[\s\S]*?\n)?[ \t]*\2(?=[\s)]|$)/g, '$3\n');
  const commands: string[][] = [[]];
  let word: string | null = null;
  const token = /'([^']*)'|"((?:\\[\s\S]|[^"\\])*)"|\\([\s\S])|([;&|()`\n])|(\s)|((?<![^\s;&|()`])#[^\n]*)|([\s\S])/g;
  for (const [, single, double, escaped, separator, space, comment, other] of text.matchAll(token) as Iterable<
    (string | undefined)[]
  >) {
    if (separator !== undefined || space !== undefined) {
      if (word !== null) commands[commands.length - 1].push(word);
      word = null;
      if (separator !== undefined) commands.push([]);
      continue;
    }
    if (comment === undefined) word = (word ?? '') + [single, double, escaped, other].join('');
  }
  if (word !== null) commands[commands.length - 1].push(word);
  return commands;
}

/** Whether the words after `git commit` skip the hooks: `--no-verify`, a beginning of it git takes, or `-n`. */
function skipsHooks(options: string[]): boolean {
  for (let at = 0; at < options.length; at += 1) {
    const option = options[at];
    if (option === '--') return false;
    if (/^--no-veri(?:fy?)?$/.test(option)) return true;
    if (COMMIT_OPTIONS_WITH_VALUE.has(option)) at += 1;
    // Short options share a dash up to one with a value, which is the rest of the word or, for most, the next one.
    const short = /^-([^-mFCctuS]*)([mFCct]$)?/.exec(option);
    if (short?.[1].includes('n')) return true;
    if (short?.[2]) at += 1;
  }
  return false;
}

/** Whether a shell line runs a `git commit` that skips the repository's hooks. */
export function commitsWithoutHooks(line: string): boolean {
  return shellCommands(line).some((words) => {
    let at = 0;
    while (at < words.length && (BEFORE_A_COMMAND.has(words[at]) || /^[A-Za-z_]\w*=/.test(words[at]))) at += 1;
    if (!/(?:^|[\\/])git(?:\.exe)?$/.test(words.at(at) ?? '')) return false;
    at += 1;
    while (words.at(at)?.startsWith('-')) at += GIT_OPTIONS_WITH_VALUE.has(words[at]) ? 2 : 1;
    return words.at(at) === 'commit' && skipsHooks(words.slice(at + 1));
  });
}
