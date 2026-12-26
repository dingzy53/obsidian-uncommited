import { MarkdownView, Modal, Notice, TFolder, normalizePath, type App, type TFile } from 'obsidian';
import { normalizeText } from '../diff';
import type { ChangedFile } from './types';

export interface DiscardDeps {
  app: App;
  headBlob(path: string, signal?: AbortSignal): Promise<Buffer | null>;
  refresh(): void;
  onClose?(): void;
}

export interface Snapshot {
  head: Buffer | null;
  /** Text content at the moment the dialog opened (open editor buffer or disk). Set when HEAD is restored as text. */
  text?: string;
  /** Size and mtime. Set when HEAD is restored as bytes, and for files that are removed rather than rewritten. */
  stat?: { size: number; mtime: number };
}

const STALE = 'The file changed since the dialog opened. Nothing was discarded.';
const NO_HEAD = 'This file has no committed version to restore.';
const UNINDEXED = 'This file is not indexed by Obsidian. Use Git in a terminal for this file.';

function fileName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

function sameHead(left: Buffer | null, right: Buffer | null): boolean {
  if (left === null || right === null) return left === right;
  return left.equals(right);
}

/** True when the content can be written as a string without changing a byte. */
function isPlainText(buffer: Buffer): boolean {
  return !buffer.includes(0) && Buffer.from(buffer.toString('utf8'), 'utf8').equals(buffer);
}

/** Git's binary flag describes the stored content, which a filter such as Git LFS replaces with text. */
function restoresBytes(file: ChangedFile, head: Buffer | null): boolean {
  return file.binary || (head !== null && !isPlainText(head));
}

function toArrayBuffer(buffer: Buffer): ArrayBuffer {
  return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer;
}

function openEditView(app: App, path: string): MarkdownView | undefined {
  const views = app.workspace.getLeavesOfType('markdown')
    .map((leaf) => leaf.view)
    .filter((view): view is MarkdownView =>
      view instanceof MarkdownView && view.file?.path === path && view.getMode() === 'source');
  const first = views[0];
  if (!first) return;
  const value = normalizeText(first.getViewData());
  if (views.some((view) => normalizeText(view.editor.getValue()) !== value || normalizeText(view.getViewData()) !== value)) {
    throw new Error('The editor is not synchronized. Save the note and try again.');
  }
  return views.find((view) => view.containerEl.isShown()) ?? first;
}

/** TFile.stat can still reflect the last vault event after an external edit. */
async function diskSnapshot(app: App, file: TFile): Promise<NonNullable<Snapshot['stat']>> {
  const path = file.path;
  const disk = openEditView(app, path) ? await app.vault.read(file) : undefined;
  const info = await app.vault.adapter.stat(path);
  if (!info || info.type !== 'file' || file.path !== path) throw new Error(STALE);
  const view = openEditView(app, path);
  if (view && (disk === undefined || normalizeText(disk) !== normalizeText(view.editor.getValue()))) {
    throw new Error('Save the open note before discarding it as bytes or moving it to trash.');
  }
  return { size: info.size, mtime: info.mtime };
}

async function checkStat(app: App, snapshot: Snapshot, file: TFile): Promise<void> {
  const current = await diskSnapshot(app, file);
  if (!snapshot.stat || snapshot.stat.size !== current.size || snapshot.stat.mtime !== current.mtime) throw new Error(STALE);
}

async function checkMissing(app: App, path: string): Promise<void> {
  if (app.vault.getAbstractFileByPath(path) || await app.vault.adapter.stat(path)) throw new Error(STALE);
}

async function ensureParentFolders(app: App, path: string, signal?: AbortSignal): Promise<void> {
  const slash = path.lastIndexOf('/');
  if (slash < 0) return;
  const parts = normalizePath(path.slice(0, slash)).split('/');
  let current = '';
  for (const part of parts) {
    current = current ? `${current}/${part}` : part;
    signal?.throwIfAborted();
    const existing = app.vault.getAbstractFileByPath(current);
    if (!existing) await app.vault.createFolder(current);
    else if (!(existing instanceof TFolder)) throw new Error('A file blocks the folder needed to restore this file.');
  }
}

async function capture(app: App, file: ChangedFile, head: Buffer | null): Promise<Snapshot> {
  if (file.path.split('/').some((part) => part.startsWith('.'))) throw new Error(UNINDEXED);
  if ((file.status === 'D' || file.status === 'M') && head === null) throw new Error(NO_HEAD);
  if ((file.status === 'A' || file.status === 'U') && head !== null) throw new Error(STALE);
  if (file.status === 'D') {
    await checkMissing(app, file.path);
    return { head };
  }
  const target = app.vault.getFileByPath(file.path);
  if (!target) throw new Error(UNINDEXED);
  if (restoresBytes(file, head) || file.status === 'A' || file.status === 'U') {
    return { head, stat: await diskSnapshot(app, target) };
  }
  const view = openEditView(app, file.path);
  return { head, text: view ? view.getViewData() : await app.vault.read(target) };
}

function effectText(file: ChangedFile): string {
  if (file.status === 'D') return 'The file will be recreated from the last commit.';
  if (file.status === 'A' || file.status === 'U') return 'The file will be moved to trash.';
  return 'The file returns to its content in the last commit.';
}

/**
 * Restore or remove one working-tree file. The Git index is never touched.
 * Re-reads HEAD and the file first, so a change made while the dialog was
 * open aborts instead of overwriting newer work.
 */
export async function performDiscard(file: ChangedFile, snapshot: Snapshot, deps: DiscardDeps, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  if (file.path.split('/').some((part) => part.startsWith('.'))) throw new Error(UNINDEXED);
  if (file.unsupported) throw new Error("Discard isn't available for this file.");
  const { app } = deps;
  const head = await deps.headBlob(file.path, signal);
  signal?.throwIfAborted();
  if (!sameHead(snapshot.head, head)) throw new Error(STALE);
  if ((file.status === 'A' || file.status === 'U') && head !== null) throw new Error(STALE);

  if (file.status === 'M') {
    const target = app.vault.getFileByPath(file.path);
    if (!target) throw new Error(STALE);
    if (snapshot.stat) {
      if (!head) throw new Error(NO_HEAD);
      await checkStat(app, snapshot, target);
      signal?.throwIfAborted();
      await app.vault.modifyBinary(target, toArrayBuffer(head));
      return;
    }
    const view = openEditView(app, file.path);
    const current = view ? view.getViewData() : await app.vault.read(target);
    signal?.throwIfAborted();
    if (target.path !== file.path || snapshot.text === undefined || current !== snapshot.text) throw new Error(STALE);
    if (!head) throw new Error(NO_HEAD);
    const text = head.toString('utf8');
    if (view) {
      const editor = view.editor;
      const from = { line: 0, ch: 0 };
      editor.transaction({
        changes: [{ from, to: editor.offsetToPos(editor.getValue().length), text }],
        selection: { from },
      });
    } else {
      await app.vault.process(target, (latest) => {
        signal?.throwIfAborted();
        if (target.path !== file.path || latest !== snapshot.text || openEditView(app, file.path)) throw new Error(STALE);
        return text;
      });
    }
    return;
  }

  if (file.status === 'D') {
    await checkMissing(app, file.path);
    if (!head) throw new Error(NO_HEAD);
    await ensureParentFolders(app, file.path, signal);
    await checkMissing(app, file.path);
    signal?.throwIfAborted();
    if (restoresBytes(file, head)) await app.vault.createBinary(file.path, toArrayBuffer(head));
    else await app.vault.create(file.path, head.toString('utf8'));
    return;
  }

  if (file.status === 'A' || file.status === 'U') {
    const target = app.vault.getFileByPath(file.path);
    if (!target) throw new Error(UNINDEXED);
    await checkStat(app, snapshot, target);
    signal?.throwIfAborted();
    await app.fileManager.trashFile(target);
    return;
  }

  throw new Error("Discard isn't available for this file.");
}

/** Modal shown before any working-tree write; cancel is the default action. */
export class DiscardModal extends Modal {
  private readonly abort = new AbortController();
  private snapshot?: Snapshot;
  private busy = false;
  private confirmButton?: HTMLButtonElement;
  private errorEl?: HTMLElement;

  constructor(app: App, private readonly file: ChangedFile, private readonly deps: DiscardDeps) {
    super(app);
  }

  onOpen(): void {
    this.titleEl.setText('Discard all changes?');
    this.contentEl.empty();
    this.contentEl.addClass('unc-discard-modal');
    this.contentEl.createDiv({ cls: 'unc-discard-target', text: this.file.path });
    this.contentEl.createDiv({ cls: 'unc-discard-effect', text: effectText(this.file) });
    if (this.file.staged) this.contentEl.createDiv({ cls: 'unc-discard-note', text: 'Staged changes stay staged.' });
    this.errorEl = this.contentEl.createDiv({ cls: 'unc-error-message' });

    const buttons = this.contentEl.createDiv({ cls: 'modal-button-container' });
    const cancel = buttons.createEl('button', { text: 'Cancel' });
    cancel.addEventListener('click', () => this.close());
    this.confirmButton = buttons.createEl('button', { cls: 'mod-warning', text: 'Discard' });
    this.confirmButton.disabled = true;
    this.confirmButton.addEventListener('click', () => { void this.confirm(); });
    cancel.focus();

    void this.prepare();
  }

  onClose(): void {
    this.abort.abort();
    this.snapshot = undefined;
    this.confirmButton = undefined;
    this.errorEl = undefined;
    this.contentEl.empty();
    this.deps.onClose?.();
  }

  private async prepare(): Promise<void> {
    const { signal } = this.abort;
    try {
      const head = await this.deps.headBlob(this.file.path, signal);
      if (signal.aborted) return;
      const snapshot = await capture(this.deps.app, this.file, head);
      if (signal.aborted) return;
      this.snapshot = snapshot;
      if (this.confirmButton) this.confirmButton.disabled = false;
    } catch (error) {
      if (this.abort.signal.aborted) return;
      this.showError(error);
    }
  }

  private showError(error: unknown): void {
    this.errorEl?.setText(error instanceof Error ? error.message : 'Unable to discard changes.');
  }

  private async confirm(): Promise<void> {
    if (!this.snapshot || this.busy) return;
    this.busy = true;
    if (this.confirmButton) this.confirmButton.disabled = true;
    try {
      await performDiscard(this.file, this.snapshot, this.deps, this.abort.signal);
      if (this.abort.signal.aborted) return;
      this.close();
      new Notice(`Discarded changes in ${fileName(this.file.path)}`);
      this.deps.refresh();
    } catch (error) {
      if (this.abort.signal.aborted) return;
      this.showError(error);
      this.busy = false;
      if (this.confirmButton) this.confirmButton.disabled = false;
    }
  }
}
