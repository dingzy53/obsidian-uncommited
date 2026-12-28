import { execFile } from 'node:child_process';
import { lstat, realpath } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { promisify } from 'node:util';
import type { TFile } from 'obsidian';
import { DEFAULT_SETTINGS, type DocumentLimits } from '../options';
import { parseNumstat, parsePorcelainV2, summarize, toChangedFiles, type UntrackedCount } from './model';
import type { ChangeSet, ChangesErrorKind, ChangesSettings } from './types';

import { gitEnvironment } from '../git-environment';

const exec = promisify(execFile);

/** Empty tree object; the diff base for a repository with no commits yet. */
export const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

/** Only the Vault operations needed to count lines in untracked files. */
export interface ChangesVault {
  getFileByPath(path: string): TFile | null;
  cachedRead(file: TFile): Promise<string>;
  readBinary(file: TFile): Promise<ArrayBuffer>;
}

export class GitStatusError extends Error {
  constructor(
    public readonly kind: ChangesErrorKind,
    message: string,
    public readonly exitCode?: number,
    public readonly stderr?: string,
  ) {
    super(message);
    this.name = 'GitStatusError';
  }
}

const NON_REGULAR = 'Symlinks, submodules and type changes are not supported here. Use Git in a terminal for this file.';
const NOT_LOCAL = "This file's committed content isn't available locally. Use Git in a terminal for this file.";
const TOO_LARGE_TO_READ = "This file's committed content is too large to read here. Use Git in a terminal for this file.";

/**
 * A Git LFS smudge downloads a missing object. An unusable server address and
 * the built-in file transfer keep it local; objects already stored still work.
 */
const LFS_LOCAL_ONLY = [
  '-c', 'lfs.url=file:///dev/null',
  '-c', 'lfs.file:///dev/null.standalonetransferagent=lfs-standalone-file',
];

/** A note quoting the spec header alone is ordinary text. */
function lfsPointerSize(content: Buffer): number | undefined {
  if (content.length > 1024) return undefined;
  const match = /^version https:\/\/git-lfs\.github\.com\/spec\/v\d+\r?\n(?:ext-[^\r\n]+\r?\n)*oid sha256:[0-9a-f]{64}\r?\nsize (\d+)(?:\r?\n)?$/.exec(content.toString('latin1'));
  return match ? Number(match[1]) : undefined;
}

const BINARY_EXTENSIONS = new Set([
  'pdf', 'png', 'jpg', 'jpeg', 'gif', 'avif', 'heic', 'webp', 'bmp', 'tif', 'tiff', 'ico', 'psd',
  'mp3', 'wav', 'm4a', 'ogg', 'flac', 'webm', 'mp4', 'mov', 'mkv', 'avi', 'zip', 'gz', '7z', 'rar',
  'docx', 'xlsx', 'pptx', 'woff', 'woff2', 'ttf', 'otf', 'sqlite', 'db', 'epub',
]);

export function isBinaryExtension(path: string): boolean {
  return BINARY_EXTENSIONS.has(extname(path).slice(1).toLowerCase());
}

const TEXT_EXTENSIONS = new Set([
  'md', 'markdown', 'txt', 'canvas', 'base', 'json', 'jsonc', 'css', 'js', 'mjs', 'cjs', 'jsx',
  'ts', 'tsx', 'html', 'htm', 'xml', 'yaml', 'yml', 'toml', 'ini', 'conf', 'cfg', 'csv', 'tsv',
  'svg', 'sh', 'bash', 'zsh', 'fish', 'py', 'rb', 'go', 'rs', 'java', 'kt', 'c', 'h', 'cpp', 'hpp',
  'cs', 'php', 'lua', 'sql', 'tex', 'org', 'log', 'srt', 'vtt',
]);

function countLines(text: string): number {
  if (!text) return 0;
  let lines = 0;
  for (let index = 0; index < text.length; index++) if (text.charCodeAt(index) === 10) lines++;
  return text.endsWith('\n') ? lines : lines + 1;
}

function samePath(left: string, right: string): boolean {
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

/**
 * Read-only Git access for the changes list. Every command runs with
 * GIT_OPTIONAL_LOCKS=0 so an open editor never contends with the owner's
 * terminal for the index lock.
 */
export class GitStatusReader {
  private controller = new AbortController();
  private counts = new Map<string, { mtime: number; size: number; value: UntrackedCount }>();

  constructor(
    private readonly vaultRoot: string,
    private readonly gitPath: () => string,
    private readonly vault: ChangesVault,
    private readonly limits: () => DocumentLimits = () => DEFAULT_SETTINGS,
  ) {}

  dispose(): void {
    this.controller.abort();
    this.counts.clear();
  }

  private async execRaw(args: string[], encoding: 'utf8' | 'buffer', maxBuffer: number, signal?: AbortSignal): Promise<string | Buffer> {
    this.assertActive();
    try {
      const executable = this.gitPath();
      const result = await exec(executable, args, {
        cwd: this.vaultRoot,
        encoding,
        windowsHide: true,
        shell: false,
        signal: signal ? AbortSignal.any([this.controller.signal, signal]) : this.controller.signal,
        timeout: 8_000,
        maxBuffer,
        env: gitEnvironment(executable),
      }) as unknown as { stdout: string | Buffer };
      return result.stdout;
    } catch (error) {
      throw this.failure(error);
    }
  }

  private failure(error: unknown): GitStatusError {
    if (error instanceof GitStatusError) return error;
    const failure = error as { code?: string | number; killed?: boolean; stderr?: string | Buffer; message?: string; name?: string };
    const stderr = typeof failure.stderr === 'string' ? failure.stderr.trim() : failure.stderr?.toString('utf8').trim() ?? '';
    if (failure.name === 'AbortError' || failure.code === 'ABORT_ERR' || this.controller.signal.aborted) {
      return new GitStatusError('other', 'The changes reader is closed.');
    }
    if (failure.code === 'ENOENT') return new GitStatusError('git-missing', 'Git was not found. Set the Git executable in settings.');
    if (failure.killed) return new GitStatusError('timeout', 'Git took too long to respond. Check the repository and try again.');
    if (failure.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return new GitStatusError('too-large', 'Git output was too large to list changes.');
    const exitCode = typeof failure.code === 'number' ? failure.code : undefined;
    const detail = stderr.slice(0, 500);
    return new GitStatusError('other', detail ? `Git failed: ${detail}` : 'Git failed. Refresh to try again.', exitCode, stderr);
  }

  private assertActive(): void {
    if (this.controller.signal.aborted) throw new GitStatusError('other', 'The changes reader is closed.');
  }

  private async runText(args: string[], maxBuffer = 32 * 1024 * 1024): Promise<string> {
    const output = await this.execRaw(args, 'utf8', maxBuffer);
    return typeof output === 'string' ? output : output.toString('utf8');
  }

  private async runBuffer(args: string[], signal?: AbortSignal): Promise<Buffer> {
    const output = await this.execRaw(args, 'buffer', 32 * 1024 * 1024, signal);
    return Buffer.isBuffer(output) ? output : Buffer.from(output);
  }

  /** The vault folder must be the repository root; otherwise the list is misleading. */
  async verifyRoot(): Promise<string> {
    let top: string;
    try {
      top = (await this.runText(['rev-parse', '--show-toplevel'])).trim();
    } catch (error) {
      if (!(error instanceof GitStatusError)) throw error;
      if (error.kind === 'git-missing' || error.kind === 'timeout') throw error;
      throw new GitStatusError('not-repo', "This vault isn't inside a Git repository.", error.exitCode, error.stderr);
    }
    try {
      const [topReal, rootReal] = await Promise.all([realpath(top), realpath(this.vaultRoot)]);
      if (!samePath(topReal, rootReal)) throw new GitStatusError('not-root', 'The vault folder must be the Git repository root.');
      return topReal;
    } catch (error) {
      if (error instanceof GitStatusError) throw error;
      throw new GitStatusError('other', 'Unable to resolve the vault or repository path.');
    }
  }

  /** HEAD hash, or null when the repository has no commits yet. */
  async head(): Promise<string | null> {
    try {
      const value = (await this.runText(['rev-parse', '--verify', '--quiet', 'HEAD'])).trim();
      return value || null;
    } catch (error) {
      if (error instanceof GitStatusError && error.exitCode === 1) return null;
      throw error;
    }
  }

  async readChangeSet(settings: ChangesSettings, isExcluded: (path: string) => boolean): Promise<ChangeSet> {
    this.assertActive();
    await this.verifyRoot();
    const output = await this.runText(['status', '--porcelain=v2', '-z', '--branch', '--no-ahead-behind',
      settings.showUntracked ? '--untracked-files=all' : '--untracked-files=no']);
    const oid = /^# branch\.oid ([0-9a-f]+|\(initial\))\0/.exec(output)?.[1];
    const head = oid === '(initial)' ? null : oid ?? await this.head();
    const status = parsePorcelainV2(output);
    const numstat = parseNumstat(await this.runText(['diff', head ?? EMPTY_TREE, '--numstat', '-z', '--find-renames', '--no-ext-diff', '--no-textconv']));
    const untracked = new Map<string, UntrackedCount>();
    const paths = status.filter((entry) => settings.showUntracked && entry.kind === 'untracked' && !isExcluded(entry.path));
    let next = 0;
    const countNext = async (): Promise<void> => {
      while (next < paths.length) {
        this.assertActive();
        const { path } = paths[next++]!;
        untracked.set(path, await this.countUntracked(path));
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, paths.length) }, countNext));
    this.assertActive();
    for (const path of this.counts.keys()) if (!untracked.has(path)) this.counts.delete(path);
    const files = toChangedFiles(status, numstat, untracked, isExcluded, settings.showUntracked);
    const { added, deleted } = summarize(files);
    return { files, added, deleted, head, updatedAt: Date.now() };
  }

  private async countUntracked(path: string): Promise<UntrackedCount> {
    if (isBinaryExtension(path)) return { added: 0, binary: true };
    const file = this.vault.getFileByPath(path);
    if (!file) return { added: 0, binary: false }; // Outside Obsidian's index, e.g. a hidden folder.
    const { size, mtime } = file.stat;
    if (size > this.limits().maxFileMiB * 1024 * 1024) return { added: 0, binary: false };
    const cached = this.counts.get(path);
    if (cached && cached.size === size && cached.mtime === mtime) return cached.value;
    try {
      let value: UntrackedCount;
      if (isTextExtension(path)) {
        const text = await this.vault.cachedRead(file);
        value = text.includes('\0') ? { added: 0, binary: true } : { added: countLines(text), binary: false };
      } else {
        const bytes = new Uint8Array(await this.vault.readBinary(file));
        value = bytes.subarray(0, 8192).includes(0) ? { added: 0, binary: true }
          : { added: countLines(new TextDecoder().decode(bytes)), binary: false };
      }
      if (!this.controller.signal.aborted && Number.isFinite(mtime) && file.stat.mtime === mtime && file.stat.size === size) {
        this.counts.set(path, { mtime, size, value });
      }
      return value;
    } catch {
      // One unreadable file must not hide the rest of the list.
      return { added: 0, binary: false };
    }
  }

  /** Check the current path too. A normal HEAD file can have been replaced by a link. */
  private async verifyWorktreePath(path: string): Promise<void> {
    const parts = path.split('/');
    if (path.includes('\\') || /^[a-z]:/i.test(path) || parts.some((part) => !part || part === '.' || part === '..')) {
      throw new GitStatusError('other', NON_REGULAR);
    }
    let current = this.vaultRoot;
    for (const [index, part] of parts.entries()) {
      current = join(current, part);
      try {
        const info = await lstat(current);
        if (info.isSymbolicLink() || (index === parts.length - 1 ? !info.isFile() : !info.isDirectory())) {
          throw new GitStatusError('other', NON_REGULAR);
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; // Deleted file or missing parent
        throw error;
      }
    }
  }

  private async headObject(path: string): Promise<string | null> {
    await this.verifyWorktreePath(path);
    const head = await this.head();
    if (!head) return null;
    const output = await this.runText(['ls-tree', '--full-tree', '-z', head, '--', path]);
    if (!output) return null;
    const entry = /^100(?:644|755) blob ([0-9a-f]+)\t([^\0]+)\0$/.exec(output);
    if (!entry || entry[2] !== path) throw new GitStatusError('other', NON_REGULAR);
    return entry[1]!;
  }

  /** Stored bytes for regular blobs and the declared payload size for LFS pointers. */
  async readHeadSize(path: string): Promise<number | null> {
    const oid = await this.headObject(path);
    if (!oid) return null;
    const size = Number((await this.runText(['cat-file', '-s', oid], 128)).trim());
    if (!Number.isSafeInteger(size) || size < 0) throw new GitStatusError('other', 'Invalid Git object size.');
    if (size > 1024) return size;
    const pointer = await this.runBuffer(['cat-file', 'blob', oid]);
    return lfsPointerSize(pointer) ?? size;
  }

  /** HEAD content of one path as Git would check it out. Missing and unborn paths return null. */
  async readHeadBlob(path: string, signal?: AbortSignal): Promise<Buffer | null> {
    signal?.throwIfAborted();
    const oid = await this.headObject(path);
    signal?.throwIfAborted();
    if (!oid) return null;
    let content: Buffer;
    try {
      content = await this.runBuffer([...LFS_LOCAL_ONLY, 'cat-file', '--filters', `--path=${path}`, oid], signal);
    } catch (error) {
      if (!(error instanceof GitStatusError)) throw error;
      if (error.kind === 'too-large') throw new GitStatusError('too-large', TOO_LARGE_TO_READ);
      if (error.exitCode !== undefined && /\bgit[- ]lfs\b|\blfs[- ]smudge\b|error downloading object/i.test(error.stderr ?? '')) {
        throw new GitStatusError('other', NOT_LOCAL, error.exitCode, error.stderr);
      }
      throw error;
    }
    await this.verifyWorktreePath(path);
    if (lfsPointerSize(content) !== undefined) throw new GitStatusError('other', NOT_LOCAL);
    return content;
  }
}

/** Extension helper shared with the view layer; keeps the text/binary rule in one place. */
export function isTextExtension(path: string): boolean {
  return TEXT_EXTENSIONS.has(extname(path).slice(1).toLowerCase());
}
