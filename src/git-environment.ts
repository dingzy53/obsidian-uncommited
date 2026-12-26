import { posix } from 'node:path';

/** A GUI-launched Obsidian can see system Git but miss its checkout filters. */
export function gitEnvironment(
  executable: string,
  inherited: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...inherited, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_LITERAL_PATHSPECS: '1', GIT_NO_LAZY_FETCH: '1',
  };
  if (platform === 'darwin') {
    const entries = new Set<string>();
    if (posix.isAbsolute(executable)) entries.add(posix.dirname(executable));
    for (const path of (inherited.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin').split(':')) {
      if (path) entries.add(path);
    }
    for (const path of ['/opt/homebrew/bin', '/usr/local/bin', '/opt/local/bin']) entries.add(path);
    env.PATH = [...entries].join(':');
  }
  return env;
}
