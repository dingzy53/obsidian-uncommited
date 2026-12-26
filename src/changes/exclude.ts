export type ExcludeMatcher = (path: string) => boolean;

export function normalizePattern(value: string): string {
  return value.trim().replace(/\\/g, '/').replace(/\*{3,}/g, '**').replace(/(?:\*\*\/){2,}/g, '**/');
}

/** Keep the reachable path offsets after each token, without backtracking. */
function glob(pattern: string, folder: boolean): ExcludeMatcher {
  if (!/[*?]/.test(pattern)) return (path) => path === pattern || (folder && path.startsWith(`${pattern}/`));
  const tokens = pattern.match(/\*\*\/?|./gsu) ?? [];
  return (path) => {
    const chars = Array.from(path);
    let prev = new Uint8Array(chars.length + 1);
    let next = new Uint8Array(chars.length + 1);
    prev[0] = 1;
    for (const token of tokens) {
      const star = token === '*' || token === '**';
      const dirs = token === '**/';
      next[0] = star || dirs ? prev[0]! : 0;
      let reachable = false;
      for (let i = 0; i < chars.length; i++) {
        const char = chars[i]!;
        if (dirs) {
          // Zero directories, or a prefix ending immediately after any slash.
          reachable ||= !!prev[i];
          next[i + 1] = prev[i + 1] || Number(reachable && char === '/');
        } else if (star) {
          next[i + 1] = prev[i + 1] || (token === '**' || char !== '/' ? next[i]! : 0);
        } else {
          next[i + 1] = (token === '?' ? char !== '/' : token === char) ? prev[i]! : 0;
        }
      }
      [prev, next] = [next, prev];
    }
    return !!prev[chars.length] || (folder && chars.some((char, i) => char === '/' && !!prev[i]));
  };
}

/** Match whole vault-relative paths. A trailing slash includes the folder's descendants. */
export function compileExcludes(patterns: readonly string[]): ExcludeMatcher {
  const matchers: ExcludeMatcher[] = [];
  for (const value of patterns) {
    const pattern = normalizePattern(value);
    if (!pattern || pattern.startsWith('#') || pattern === '/') continue;
    const folder = pattern.endsWith('/');
    matchers.push(glob(folder ? pattern.slice(0, -1) : pattern, folder));
  }
  return (path) => matchers.some((matcher) => matcher(path));
}
