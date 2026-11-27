/** Compare a runner title with literal pieces in order. Taking the earliest match leaves room for every later piece. */
export function matchTitle(fullName: string, parameterized: boolean, dynamic: boolean): (name: string) => boolean {
  const literals = [''];
  const fragments = dynamic ? fullName.split(/(`[^`]*`)/) : [fullName];
  for (const [index, fragment] of fragments.entries()) {
    const chunks = index % 2 === 0 ? [fragment] : fragment.slice(1, -1).split(/\$\{[^}]*\}/);
    for (const [chunkIndex, chunk] of chunks.entries()) {
      if (chunkIndex > 0) literals.push('');
      const parts = parameterized ? chunk.split(/%[sdifjoOp#%]|\$\w+(?:\.\w+)*/) : [chunk];
      literals[literals.length - 1] += parts[0];
      for (const part of parts.slice(1)) literals.push(part);
    }
  }
  const [prefix] = literals;
  if (literals.length === 1) return (name) => name === prefix;
  const suffix = literals[literals.length - 1];
  const middle = literals.slice(1, -1);
  return (name) => {
    if (!name.startsWith(prefix) || !name.endsWith(suffix)) return false;
    let offset = prefix.length;
    for (const literal of middle) {
      const found = name.indexOf(literal, offset);
      if (found < 0) return false;
      offset = found + literal.length;
    }
    return offset <= name.length - suffix.length;
  };
}
