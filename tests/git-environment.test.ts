import { describe, expect, it } from 'vitest';
import { gitEnvironment } from '../src/git-environment';

describe('read-only Git process environment', () => {
  it('retains the inherited search order and appends missing package manager paths on macOS', () => {
    const env = { PATH: '/usr/bin:/bin:/usr/local/bin', LANG: 'en_US' };
    expect(gitEnvironment('git', env, 'darwin')).toMatchObject({
      PATH: '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin:/opt/local/bin', LANG: 'en_US',
    });
    expect(env.PATH).toBe('/usr/bin:/bin:/usr/local/bin');
  });

  it('lets an explicitly selected Git installation find its sibling programs first', () => {
    const env = gitEnvironment('/Applications/My Git/bin/git', { PATH: ':/usr/bin:' }, 'darwin');
    expect(env.PATH).toBe('/Applications/My Git/bin:/usr/bin:/opt/homebrew/bin:/usr/local/bin:/opt/local/bin');
  });

  it('keeps Windows PATH casing and disables optional Git writes and on-demand fetches', () => {
    const env = gitEnvironment('git', { Path: 'C:\\Git\\bin', GIT_TERMINAL_PROMPT: '1' }, 'win32');
    expect(env).toEqual({
      Path: 'C:\\Git\\bin', GIT_TERMINAL_PROMPT: '0', GIT_LITERAL_PATHSPECS: '1',
      GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1',
    });
  });
});
