import { execFile } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, extname, join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TFile } from 'obsidian';
import { GitStatusError, GitStatusReader, type ChangesVault } from '../../src/changes/git-status';
import { compileExcludes } from '../../src/changes/exclude';
import { DEFAULT_CHANGES_SETTINGS } from '../../src/changes/settings';

const exec = promisify(execFile);
let root: string;

async function git(...args: string[]): Promise<string> {
  return (await exec('git', args, { cwd: root, encoding: 'utf8', windowsHide: true })).stdout;
}
async function note(path: string, content: string | Buffer): Promise<void> {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), content);
}
async function commit(message = 'test commit'): Promise<void> {
  await git('add', '--all');
  await git('commit', '-qm', message);
}
function vaultAt(base: string): ChangesVault {
  return {
    getFileByPath(path: string) {
      try {
        const info = statSync(join(base, path));
        if (!info.isFile()) return null;
        return { path, extension: extname(path).slice(1), stat: { size: info.size, mtime: info.mtimeMs } } as unknown as TFile;
      } catch {
        return null;
      }
    },
    async cachedRead(file: TFile) {
      return readFile(join(base, file.path), 'utf8');
    },
    async readBinary(file: TFile) {
      const buffer = await readFile(join(base, file.path));
      return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer;
    },
  };
}
function reader(base = root, gitPath = 'git'): GitStatusReader {
  return new GitStatusReader(base, () => gitPath, vaultAt(base));
}
const everything = () => false;
const settings = { ...DEFAULT_CHANGES_SETTINGS };
const excluded = compileExcludes(['.obsidian/']);

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'uncommitted-'));
  await git('init', '-q', '-b', 'main');
  await git('config', 'user.name', 'Changes Test');
  await git('config', 'user.email', 'test@example.invalid');
  await git('config', 'commit.gpgsign', 'false');
  await git('config', 'core.autocrlf', 'false');
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

describe('change set reads', () => {
  it('reports a clean repository as no changes and exposes HEAD', async () => {
    await note('note.md', 'content\n');
    await commit();
    const status = reader();
    try {
      const set = await status.readChangeSet(settings, everything);
      expect(set.files).toEqual([]);
      expect(set.added).toBe(0);
      expect(set.deleted).toBe(0);
      expect(set.head).toMatch(/^[0-9a-f]{40,64}$/);
      expect(set.updatedAt).toBeGreaterThan(0);
    } finally { status.dispose(); }
  });

  it('classifies modified, added, deleted, renamed, untracked and binary files', async () => {
    await note('modified.md', 'one\ntwo\n');
    await note('staged.md', 'placeholder\n');
    await note('deleted-unstaged.md', 'gone\n');
    await note('deleted-staged.md', 'gone\n');
    await note('rename-me.md', 'rename\n');
    await note('image.bin', Buffer.from([0, 1, 2, 3]));
    await commit();

    await note('modified.md', 'one\nchanged\n');
    await note('added.md', 'added one\nadded two\n');
    await git('add', 'added.md');
    await rm(join(root, 'deleted-unstaged.md'));
    await git('rm', '-q', 'deleted-staged.md');
    await git('mv', 'rename-me.md', 'renamed.md');
    await note('dir/sub/untracked.md', 'new one\nnew two\nnew three');
    await note('image.bin', Buffer.from([0, 1, 2, 3, 4]));

    const status = reader();
    try {
      const set = await status.readChangeSet(settings, everything);
      expect(set.files.map((file) => [file.path, file.status, file.added, file.deleted, file.binary, file.oldPath]))
        .toEqual([
          ['added.md', 'A', 2, 0, false, undefined],
          ['deleted-staged.md', 'D', 0, 1, false, undefined],
          ['deleted-unstaged.md', 'D', 0, 1, false, undefined],
          ['dir/sub/untracked.md', 'U', 3, 0, false, undefined],
          ['image.bin', 'M', 0, 0, true, undefined],
          ['modified.md', 'M', 1, 1, false, undefined],
          ['renamed.md', 'R', 0, 0, false, 'rename-me.md'],
        ]);
      expect(set.added).toBe(6);
      expect(set.deleted).toBe(3);
    } finally { status.dispose(); }
  });

  it('omits staged additions deleted again and shows the original deleted rename path', async () => {
    await note('before.md', 'one\ntwo\n');
    await commit();
    await git('mv', 'before.md', 'after.md');
    await note('added.md', 'new');
    await git('add', 'added.md');
    await rm(join(root, 'added.md'));
    await rm(join(root, 'after.md'));
    const status = reader();
    try {
      const set = await status.readChangeSet(settings, everything);
      expect(set.files).toHaveLength(1);
      expect(set.files[0]).toMatchObject({ path: 'before.md', status: 'D', staged: true, deleted: 2 });
      expect(await git('ls-files')).toContain('added.md');
    } finally { status.dispose(); }
  });

  it('counts text, binary and oversized untracked files', async () => {
    await note('tracked.md', 'base\n');
    await commit();
    await note('text.md', 'one\ntwo');
    await note('text-with-newline.md', 'one\ntwo\n');
    await note('empty.md', '');
    await note('blob.unknown', Buffer.from([65, 0, 66]));
    await note('huge.md', 'x'.repeat(1024 * 1024 + 10));

    const status = new GitStatusReader(root, () => 'git', vaultAt(root), () => ({ maxFileMiB: 1, maxLines: 20_000 }));
    try {
      const set = await status.readChangeSet(settings, everything);
      expect(set.files.map((file) => [file.path, file.status, file.added, file.binary]))
        .toEqual([
          ['blob.unknown', 'U', 0, true],
          ['empty.md', 'U', 0, false],
          ['huge.md', 'U', 0, false],
          ['text-with-newline.md', 'U', 2, false],
          ['text.md', 'U', 2, false],
        ]);
    } finally { status.dispose(); }
  });

  it('skips large attachments and reuses untracked counts only while the file is unchanged and listed', async () => {
    await note('video.MP4', Buffer.alloc(3 * 1024 * 1024));
    await note('new.md', 'one\n');
    const vault = vaultAt(root);
    const text = vi.spyOn(vault, 'cachedRead');
    const binary = vi.spyOn(vault, 'readBinary');
    const status = new GitStatusReader(root, () => 'git', vault);
    try {
      const first = await status.readChangeSet(settings, everything);
      expect(first.files.find((file) => file.path === 'video.MP4')).toMatchObject({ binary: true, added: 0 });
      expect((await status.readChangeSet(settings, everything)).added).toBe(1);
      expect(text).toHaveBeenCalledTimes(1);
      await note('new.md', 'one\ntwo\n');
      expect((await status.readChangeSet(settings, everything)).added).toBe(2);
      expect(text).toHaveBeenCalledTimes(2);
      await status.readChangeSet(settings, () => true);
      await status.readChangeSet(settings, everything);
      expect(text).toHaveBeenCalledTimes(3);
      expect(binary).not.toHaveBeenCalled();
    } finally { status.dispose(); }
  });

  it('handles a repository with no commits yet', async () => {
    await note('staged.md', 'one\ntwo\n');
    await git('add', 'staged.md');
    await note('untracked.md', 'new\n');
    const status = reader();
    try {
      const set = await status.readChangeSet(settings, everything);
      expect(set.head).toBeNull();
      expect(set.files.map((file) => [file.path, file.status, file.added])).toEqual([
        ['staged.md', 'A', 2],
        ['untracked.md', 'U', 1],
      ]);
    } finally { status.dispose(); }
  });

  it('reports unresolved merge conflicts', async () => {
    await note('note.md', 'base\n');
    await commit();
    await git('checkout', '-qb', 'conflict');
    await note('note.md', 'branch\n');
    await commit();
    await git('checkout', '-q', 'main');
    await note('note.md', 'main\n');
    await commit();
    await expect(git('merge', '--no-edit', 'conflict')).rejects.toBeDefined();
    const status = reader();
    try {
      const set = await status.readChangeSet(settings, everything);
      expect(set.files.find((file) => file.path === 'note.md')).toMatchObject({ status: '!' });
    } finally { status.dispose(); }
  });

  it('clears the list after the owner commits in a terminal', async () => {
    await note('note.md', 'one\n');
    await commit();
    await note('note.md', 'two\n');
    const status = reader();
    try {
      expect((await status.readChangeSet(settings, everything)).files).toHaveLength(1);
      await commit();
      expect((await status.readChangeSet(settings, everything)).files).toHaveLength(0);
    } finally { status.dispose(); }
  });

  it('honors excludes and the untracked toggle', async () => {
    await note('.obsidian/app.json', '{}\n');
    await note('visible.md', 'x\n');
    const status = reader();
    try {
      expect((await status.readChangeSet(settings, excluded)).files.map((file) => file.path)).toEqual(['visible.md']);
      expect((await status.readChangeSet({ ...settings, showUntracked: false }, everything)).files).toEqual([]);
    } finally { status.dispose(); }
  });

  it('reads HEAD content but never the index or working tree', async () => {
    await note('note.md', 'HEAD\n');
    await commit();
    await note('note.md', 'working\n');
    await git('add', 'note.md');
    await note('note.md', 'later\n');
    const status = reader();
    try {
      expect((await status.readHeadBlob('note.md'))?.toString('utf8')).toBe('HEAD\n');
      expect(await status.readHeadBlob('missing.md')).toBeNull();
    } finally { status.dispose(); }
  });

  it('reads the size of a binary file larger than the checkout limit', async () => {
    await note('movie.mp4', Buffer.alloc(33 * 1024 * 1024));
    await commit();
    const status = reader();
    try {
      expect(await status.readHeadSize('movie.mp4')).toBe(33 * 1024 * 1024);
      expect(await status.readHeadSize('missing.mp4')).toBeNull();
    } finally { status.dispose(); }
  });

  it('returns no HEAD blob when the repository has no commits yet', async () => {
    await note('staged.md', 'new\n');
    await git('add', 'staged.md');
    const status = reader();
    try {
      expect(await status.readHeadBlob('staged.md')).toBeNull();
    } finally { status.dispose(); }
  });

  it('does not write the index or leave an index lock behind', async () => {
    await note('note.md', 'HEAD\n');
    await commit();
    await note('note.md', 'working\n');
    await git('add', 'note.md');
    await note('note.md', 'later\n');
    const index = join(root, '.git/index');
    const before = await readFile(index);
    const beforeStat = await stat(index);
    const status = reader();
    try {
      await status.readChangeSet(settings, everything);
    } finally { status.dispose(); }
    expect(await readFile(index)).toEqual(before);
    expect((await stat(index)).mtimeMs).toBe(beforeStat.mtimeMs);
    expect(existsSync(join(root, '.git/index.lock'))).toBe(false);
  });
});

describe('committed content under filters', () => {
  /** Stand-in for a filter such as Git LFS: the repository stores `fake:<base64>`, the working tree has the real bytes. */
  const FILTER = `
const { execFileSync } = require('node:child_process');
const chunks = [];
process.stdin.on('data', (chunk) => chunks.push(chunk)).on('end', () => {
  const input = Buffer.concat(chunks);
  const mode = process.argv[2];
  if (mode === 'clean') process.stdout.write(input.toString().startsWith('fake:') ? input : 'fake:' + input.toString('base64'));
  else if (mode === 'smudge') process.stdout.write(Buffer.from(input.toString().slice(5), 'base64'));
  else if (mode === 'config') process.stdout.write(execFileSync('git', ['config', '--get-regexp', '^lfs[.]'], { stdio: ['ignore', 'pipe', 'pipe'] }));
  else if (mode === 'large') process.stdout.write(Buffer.alloc(33 * 1024 * 1024));
  else process.exit(1);
});
`;
  let scripts: string;

  async function useFilter(smudge: 'smudge' | 'config' | 'large' | 'fail'): Promise<void> {
    const command = (mode: string) => `"${process.execPath}" "${join(scripts, 'filter.cjs')}" ${mode}`.replace(/\\/g, '/');
    await git('config', 'filter.fake.clean', command('clean'));
    await git('config', 'filter.fake.smudge', command(smudge));
    await git('config', 'filter.fake.required', 'true');
  }

  beforeEach(async () => {
    scripts = await mkdtemp(join(tmpdir(), 'uncommitted-filter-'));
    await writeFile(join(scripts, 'filter.cjs'), FILTER);
    await useFilter('smudge');
    await note('.gitattributes', '*.fake filter=fake\n');
  });
  afterEach(async () => { await rm(scripts, { recursive: true, force: true }); });

  it.each(['image.fake', 'sub dir/\u00e9t\u00e9 \u{1f33b}.fake'])('reads %s as Git would check it out', async (path) => {
    const original = Buffer.from([0x89, 0x50, 0, 0xff, 0xe9, 10]);
    await note(path, original);
    await commit();
    expect(await git('cat-file', 'blob', `HEAD:${path}`)).toMatch(/^fake:/);
    const status = reader();
    try {
      await note(path, Buffer.from([0, 1]));
      const [file] = (await status.readChangeSet(settings, everything)).files;
      expect(file).toMatchObject({ path, status: 'M', binary: false });
      expect(await status.readHeadBlob(path)).toEqual(original);
      await rm(join(root, path));
      expect(await status.readHeadBlob(path)).toEqual(original);
    } finally { status.dispose(); }
  });

  it('reads a path that looks like a revision range', async () => {
    await note('v', 'one\n');
    await note('v..HEAD', 'two\n');
    await commit();
    const status = reader();
    try {
      expect((await status.readHeadBlob('v..HEAD'))?.toString('utf8')).toBe('two\n');
    } finally { status.dispose(); }
  });

  it('applies the configured line endings', async () => {
    await note('note.md', 'one\ntwo\n');
    await commit();
    await git('config', 'core.autocrlf', 'true');
    const status = reader();
    try {
      expect((await status.readHeadBlob('note.md'))?.toString('utf8')).toBe('one\r\ntwo\r\n');
    } finally { status.dispose(); }
  });

  it('refuses to expose a symlink target as file content', async () => {
    await note('target', 'elsewhere.md');
    const target = (await git('hash-object', '-w', '--no-filters', 'target')).trim();
    await git('update-index', '--add', '--cacheinfo', `120000,${target},link.fake`);
    await git('commit', '-qm', 'link');
    const status = reader();
    try {
      await expect(status.readHeadBlob('link.fake')).rejects.toThrow('Symlinks');
      const set = await status.readChangeSet(settings, everything);
      expect(set.files.find((file) => file.path === 'link.fake')?.unsupported).toBe(true);
    } finally { status.dispose(); }
  });

  it('refuses a committed submodule before attempting to read blob bytes', async () => {
    await note('file.md', 'base');
    await commit();
    const oid = (await git('rev-parse', 'HEAD')).trim();
    await git('update-index', '--add', '--cacheinfo', `160000,${oid},module`);
    await git('commit', '-qm', 'module');
    const status = reader();
    try {
      await expect(status.readHeadBlob('module')).rejects.toThrow('submodules');
    } finally { status.dispose(); }
  });

  it.skipIf(process.platform === 'win32')('refuses worktree links in place of files or their parents', async () => {
    await note('regular.md', 'regular');
    await note('folder/a.md', 'nested');
    await commit();
    await rm(join(root, 'regular.md'));
    await symlink('folder/a.md', join(root, 'regular.md'));
    const status = reader();
    try {
      await expect(status.readHeadBlob('regular.md')).rejects.toThrow('Symlinks');
      await symlink('folder', join(root, 'linked'));
      await expect(status.readHeadBlob('linked/a.md')).rejects.toThrow('Symlinks');
      expect(await readFile(join(root, 'folder/a.md'), 'utf8')).toBe('nested');
    } finally { status.dispose(); }
  });

  it('refuses a folder that was replaced by a file', async () => {
    await note('folder/note.md', 'one\n');
    await commit();
    const status = reader();
    try {
      await expect(status.readHeadBlob('folder')).rejects.toThrow('type changes');
    } finally { status.dispose(); }
  });

  it('refuses a filter that fails and a filter result that is too large', async () => {
    await note('image.fake', Buffer.from([0, 1]));
    await commit();
    const status = reader();
    try {
      await useFilter('fail');
      await expect(status.readHeadBlob('image.fake')).rejects.toThrow(/filter .*failed/i);
      await useFilter('large');
      await expect(status.readHeadBlob('image.fake')).rejects.toThrow("This file's committed content is too large to read here. Use Git in a terminal for this file.");
    } finally { status.dispose(); }
  });

  it('keeps notes that mention the LFS format without a complete pointer', async () => {
    const text = 'version https://git-lfs.github.com/spec/v1\nThe spec uses object identifiers.\n';
    await note('guide.md', text);
    await commit();
    const status = reader();
    try {
      expect((await status.readHeadBlob('guide.md'))?.toString()).toBe(text);
    } finally { status.dispose(); }
  });

  it('refuses a Git LFS pointer when no filter replaced it', async () => {
    await note('image.png', `version https://git-lfs.github.com/spec/v1\noid sha256:${'a'.repeat(64)}\nsize 5000\n`);
    await commit();
    const status = reader();
    try {
      expect(await status.readHeadSize('image.png')).toBe(5000);
      await expect(status.readHeadBlob('image.png')).rejects.toThrow("This file's committed content isn't available locally. Use Git in a terminal for this file.");
    } finally { status.dispose(); }
  });

  it('overrides the Git LFS server and transfer program so nothing is downloaded', async () => {
    await note('image.fake', Buffer.from([0, 1]));
    await commit();
    await git('config', 'lfs.url', 'http://127.0.0.1:9/configured');
    await useFilter('config');
    const status = reader();
    try {
      const config = (await status.readHeadBlob('image.fake'))!.toString('utf8').trim().split('\n');
      expect(config.filter((line) => line.startsWith('lfs.url ')).pop()).toBe('lfs.url file:///dev/null');
      expect(config).toContain('lfs.file:///dev/null.standalonetransferagent lfs-standalone-file');
    } finally { status.dispose(); }
  });

  it('recognizes a new file when Git messages are translated', async () => {
    await note('note.md', 'HEAD\n');
    await commit();
    // Node stands in for the Git executable: it runs the file in the vault named after the subcommand.
    const translated = `
const { spawnSync } = require('node:child_process');
const { basename } = require('node:path');
const result = spawnSync('git', [basename(process.argv[1]), ...process.argv.slice(2)]);
process.stdout.write(result.stdout);
if (result.status && result.stderr.length) process.stderr.write('Schwerwiegend: Pfad ist ung\u00fcltig');
process.exitCode = result.status;
`;
    for (const command of ['rev-parse', 'ls-tree', 'cat-file']) await note(command, translated);
    const status = reader(root, process.execPath);
    try {
      expect(await status.readHeadBlob('new.md')).toBeNull();
    } finally { status.dispose(); }
  });
});

describe('repository errors', () => {
  it('rejects a vault that is only a subfolder of the repository', async () => {
    await mkdir(join(root, 'vault'));
    await note('vault/note.md', 'nested\n');
    await commit();
    const status = reader(join(root, 'vault'));
    try {
      await expect(status.readChangeSet(settings, everything)).rejects.toMatchObject({ kind: 'not-root' });
    } finally { status.dispose(); }
  });

  it('rejects a folder that is not a repository', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'uncommitted-outside-'));
    try {
      const status = reader(outside);
      await expect(status.readChangeSet(settings, everything)).rejects.toMatchObject({ kind: 'not-repo' });
      status.dispose();
    } finally { await rm(outside, { recursive: true, force: true }); }
  });

  it('reports a missing Git executable', async () => {
    const status = reader(root, join(root, 'missing-git'));
    try {
      await expect(status.readChangeSet(settings, everything)).rejects.toMatchObject({ kind: 'git-missing' });
    } finally { status.dispose(); }
  });

  it('stops work after disposal', async () => {
    const status = reader();
    status.dispose();
    await expect(status.readChangeSet(settings, everything)).rejects.toBeInstanceOf(GitStatusError);
  });
});
