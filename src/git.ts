import { execFile } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { assertTextSize } from './diff';
import { DEFAULT_SETTINGS, type DocumentLimits } from './options';
import { PluginError, type ErrorValues } from './errors';

import { gitEnvironment } from './git-environment';

const exec = promisify(execFile);

export interface GitBaseline {
  content: string;
  head: string | null;
  isNew: boolean;
  untracked?: boolean;
}
export type BaselineRead = (path: string) => Promise<GitBaseline>;

export class GitReadError extends PluginError {
  constructor(
    public readonly reason: 'untracked' | 'unavailable' | 'repository' | 'conflict' | 'read',
    message: string,
    values?: ErrorValues,
    public readonly head: string | null = null,
  ) { super(message, values); }
}
interface ProcessError extends Error { code?: string | number; stderr?: string; killed?: boolean }
interface LocatedFile { vaultPath: string; path: string }

function readError(error: unknown): Error {
  if (error instanceof PluginError) return error;
  const failure = error as ProcessError;
  const detail = failure.stderr?.trim().slice(0, 500) || failure.message;
  return detail ? new GitReadError('read', 'Git read failed: {detail}', { detail }) : new GitReadError('read', 'Failed to read Git. Refresh and try again.');
}

/** One owner per plugin. Only immutable blob contents survive a refresh cycle. */
export class GitBaselineReader {
  private controller = new AbortController();
  private blobs = new Map<string, string>();
  private cachedBytes = 0;

  private limits: DocumentLimits;

  constructor(private vaultRoot: string, private gitPath = 'git', limits: DocumentLimits = DEFAULT_SETTINGS) { this.limits = { ...limits }; }

  read(path: string): Promise<GitBaseline> { return this.batch([path])(path); }

  /** Lazy, sequential Git I/O; metadata is shared only by the paths in this batch. */
  batch(paths: readonly string[]): BaselineRead {
    let pending: Promise<Map<string, GitBaseline | Error>> | undefined;
    return async (path) => {
      this.controller.signal.throwIfAborted();
      pending ??= this.readBatch([...new Set(paths)]);
      const result = (await pending).get(path);
      this.controller.signal.throwIfAborted();
      if (!result) throw new GitReadError('read', 'The document is not in this refresh batch.');
      if (result instanceof Error) throw result;
      return result;
    };
  }

  private async run(cwd: string, args: string[]): Promise<string> {
    this.controller.signal.throwIfAborted();
    try {
      const { stdout } = await exec(this.gitPath, args, {
        cwd, encoding: 'utf8', windowsHide: true, shell: false,
        signal: this.controller.signal, timeout: 8_000, maxBuffer: this.limits.maxFileMiB * 1024 * 1024 + 64 * 1024,
        env: gitEnvironment(this.gitPath),
      });
      return stdout;
    } catch (error) {
      const failure = error as ProcessError;
      if (failure.code === 'ENOENT') throw new GitReadError('unavailable', 'Git was not found. Install Git or set its full executable path in the plugin settings.');
      if (failure.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw new GitReadError('read', 'Git output exceeds the current read limit ({size} MiB). Increase the document size limit in plugin settings.', { size: this.limits.maxFileMiB });
      if (failure.killed) throw new GitReadError('read', 'Git timed out. Check the repository or executable path, then refresh.');
      throw error;
    }
  }

  private async readBatch(paths: string[]): Promise<Map<string, GitBaseline | Error>> {
    const results = new Map<string, GitBaseline | Error>();
    const roots = new Map<string, string>();
    const repositories = new Map<string, LocatedFile[]>();
    for (const vaultPath of paths) {
      this.controller.signal.throwIfAborted();
      try {
        const absolute = resolve(this.vaultRoot, vaultPath);
        const inside = relative(this.vaultRoot, absolute);
        if (inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) throw new GitReadError('read', 'The document path is outside the vault.');
        let directory: string;
        let root: string;
        try {
          // Physical directories resolve aliases; file symlinks still fail the index check.
          directory = await realpath(dirname(absolute));
          root = roots.get(directory) ?? (await this.run(directory, ['rev-parse', '--show-toplevel'])).replace(/[\r\n]+$/, '');
          roots.set(directory, root);
        } catch (error) {
          if (error instanceof GitReadError) throw error;
          throw new GitReadError('repository', 'Cannot access the Git repository. Check the document location, permissions, and safe.directory configuration.');
        }
        const files = repositories.get(root) ?? [];
        files.push({ vaultPath, path: relative(root, resolve(directory, basename(absolute))).split(sep).join('/') });
        repositories.set(root, files);
      } catch (error) { results.set(vaultPath, readError(error)); }
    }
    for (const [root, files] of repositories) {
      try {
        let head: string | null;
        try { head = (await this.run(root, ['rev-parse', '--verify', '--quiet', 'HEAD'])).trim(); }
        catch (error) { if ((error as ProcessError).code === 1) head = null; else throw error; }
        let renames: Promise<Map<string, string>> | undefined;
        // Bound argv size on Windows; don't scan the whole index of a larger parent repo.
        for (let start = 0; start < files.length; start += 32) {
          const chunk = files.slice(start, start + 32);
          const names = chunk.map((file) => file.path);
          const index = this.entries(await this.run(root, ['ls-files', '--stage', '-z', '--', ...names]));
          const tree = head ? this.entries(await this.run(root, ['ls-tree', '-z', head, '--', ...names])) : new Map<string, string[]>();
          for (const file of chunk) {
            try {
              const entries = index.get(file.path);
              if (!entries?.length) throw new GitReadError('untracked', 'This document is not tracked by Git. Run git add, then refresh the diff.', undefined, head);
              if (entries.some((entry) => !/^\d+ [0-9a-f]+ 0$/.test(entry))) throw new GitReadError('conflict', 'This document has unresolved merge conflicts. Resolve them, then refresh.');
              if (entries.some((entry) => !/^100(?:644|755) /.test(entry))) throw new GitReadError('read', 'Symlinks and submodule files are not supported.');
              let object = tree.get(file.path)?.[0];
              if (!object && head) {
                renames ??= this.renamedObjects(root, head);
                object = (await renames).get(file.path);
              }
              if (!object) { results.set(file.vaultPath, { content: '', head, isNew: true }); continue; }
              const blob = /^100(?:644|755) blob ([0-9a-f]+)$/.exec(object)?.[1];
              if (!blob) throw new GitReadError('read', 'The HEAD object is not a regular Markdown file.');
              results.set(file.vaultPath, { content: await this.readBlob(root, blob), head, isNew: false });
            } catch (error) { results.set(file.vaultPath, readError(error)); }
          }
        }
      } catch (error) {
        for (const file of files) results.set(file.vaultPath, readError(error));
      }
    }
    return results;
  }

  /** Raw rename records already contain the original mode and full HEAD blob id. */
  private async renamedObjects(root: string, head: string): Promise<Map<string, string>> {
    const scope = relative(root, await realpath(this.vaultRoot));
    const args = ['diff', '--cached', '--raw', '-z', '--no-abbrev', '--find-renames',
      '--diff-filter=R', '--no-ext-diff', '--no-textconv', head, '--'];
    if (scope && scope !== '..' && !scope.startsWith(`..${sep}`) && !isAbsolute(scope)) args.push(scope.split(sep).join('/'));
    const records = (await this.run(root, args)).split('\0');
    const objects = new Map<string, string>();
    for (let i = 0; i + 2 < records.length; i += 3) {
      const match = /^:(\d+) \d+ ([0-9a-f]+) [0-9a-f]+ R\d+$/.exec(records[i]!);
      if (match) objects.set(records[i + 2]!, `${match[1]} blob ${match[2]}`);
    }
    return objects;
  }

  private entries(output: string): Map<string, string[]> {
    const entries = new Map<string, string[]>();
    for (const entry of output.split('\0')) {
      const tab = entry.indexOf('\t');
      if (tab < 0) continue;
      const path = entry.slice(tab + 1);
      const values = entries.get(path) ?? [];
      values.push(entry.slice(0, tab));
      entries.set(path, values);
    }
    return entries;
  }

  private async readBlob(root: string, blob: string): Promise<string> {
    const key = `${root}\0${blob}`;
    let content = this.blobs.get(key);
    if (content !== undefined) { this.blobs.delete(key); this.blobs.set(key, content); return content; }
    content = await this.run(root, ['cat-file', 'blob', blob]);
    assertTextSize(content, this.limits);
    this.controller.signal.throwIfAborted();
    if (!this.blobs.has(key)) this.cachedBytes += Buffer.byteLength(content, 'utf8');
    this.blobs.set(key, content);
    while (this.cachedBytes > 16 * 1024 * 1024 || this.blobs.size > 128) {
      const oldest = this.blobs.entries().next().value!;
      this.blobs.delete(oldest[0]);
      this.cachedBytes -= Buffer.byteLength(oldest[1], 'utf8');
    }
    return content;
  }

  dispose(): void { this.controller.abort(); this.blobs.clear(); this.cachedBytes = 0; }
}

/** Restoration uses an independent, uncached read rather than the poller's batch. */
export async function readGitBaseline(vaultRoot: string, vaultPath: string, gitPath = 'git', signal?: AbortSignal, limits: DocumentLimits = DEFAULT_SETTINGS): Promise<GitBaseline> {
  const reader = new GitBaselineReader(vaultRoot, gitPath, limits);
  const abort = () => reader.dispose();
  signal?.throwIfAborted();
  signal?.addEventListener('abort', abort, { once: true });
  try { return await reader.read(vaultPath); }
  finally { signal?.removeEventListener('abort', abort); reader.dispose(); }
}
