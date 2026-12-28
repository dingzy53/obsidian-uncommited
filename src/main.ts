import { editorInfoField, FileSystemAdapter, MarkdownView, Notice, Plugin, TFile, type Command } from 'obsidian';
import { editorDiffExtension } from './editor';
import { GitBaselineReader, readGitBaseline, GitReadError, type BaselineRead, type GitBaseline } from './git';
// fork: changes list
import { matchesMarkdown } from './changes/open';
import { installChanges } from './changes';
import type { ChangesController } from './changes/controller';
import { DEFAULT_CHANGES_SETTINGS, normalizeChangesSettings } from './changes/settings';
import type { ChangesSettings } from './changes/types';
import { DIFF_ICON, DIFF_VIEW, DiffPanel } from './panel';
import { DiffSettingTab } from './settings';
import { DEFAULT_SETTINGS, normalizeSettings, type DiffSettings } from './options';
import { BackgroundDiff } from './background-diff';
import workerSource from 'bmd:diff-worker';
import { DiffStore, type ReadyDiffState } from './store';
import { normalizeText, type LineChange } from './diff';
import { executeChangeRevert } from './revert';
import { RevertChangeModal } from './revert-modal';
import { revealSourceLine } from './source-navigation';
import { PluginError } from './errors';

export default class BetterMdDiff extends Plugin {
  settings: DiffSettings = { ...DEFAULT_SETTINGS };
  // fork: changes list settings live under the `changes` key of data.json.
  changesSettings: ChangesSettings = { ...DEFAULT_CHANGES_SETTINGS };
  private changesController?: ChangesController;
  store!: DiffStore;
  private selectedPath?: string;
  private timers = new Map<string, number>();
  private trackedPaths = new Set<string>();
  private contentReads = new Map<string, symbol>();
  private stopped = false;
  private refreshing = false;
  private refreshQueued = false;
  private reader!: GitBaselineReader;
  private status!: HTMLElement;
  private revertModal?: RevertChangeModal;
  private gitPollTimer?: number;
  private appliedReadSettings = { ...DEFAULT_SETTINGS };
  private appliedShowUntracked = DEFAULT_CHANGES_SETTINGS.showUntracked;

  async onload(): Promise<void> {
    // fork: read both upstream settings and the changes list settings once.
    const raw = await this.loadData() as Record<string, unknown> | null;
    if (this.stopped) return;
    this.changesSettings = normalizeChangesSettings(raw?.changes, this.changesDefaults());
    this.appliedShowUntracked = this.changesSettings.showUntracked;
    this.settings = normalizeSettings(raw);
    this.appliedReadSettings = { ...this.settings };
    const adapter = this.app.vault.adapter;
    if (!(adapter instanceof FileSystemAdapter)) {
      new Notice('Uncommitted works with local repositories on desktop only.');
      return;
    }
    try {
      this.registerView(DIFF_VIEW, (leaf) => new DiffPanel(leaf, {
        store: this.store,
        settings: () => this.settings,
        currentPath: () => this.selectedPath,
        refresh: (path) => this.refresh(path, true),
        navigate: (path, line, focus, center) => { void this.navigate(path, line, focus, center); },
        revert: (snapshot, change) => this.confirmRevert(snapshot, change),
      }));
    } catch (error) {
      if (!(error instanceof Error) || !/already|duplicate|existing view/i.test(error.message)) throw error;
      new Notice('The diff view is already registered. Disable Better MD Diff and reload Uncommitted.');
      return;
    }
    this.reader = new GitBaselineReader(adapter.getBasePath(), this.settings.gitPath, this.settings);
    this.register(() => this.reader.dispose());
    const background = new BackgroundDiff(workerSource);
    this.register(() => background.dispose());
    this.store = new DiffStore((path) => this.readBaselineWithUntracked(path), this.settings.contextLines, this.settings, background.compute);
    this.register(() => this.store.dispose());
    this.registerEditorExtension(editorDiffExtension({
      store: this.store,
      getPath: (view) => view.state.field(editorInfoField, false)?.file?.path,
      enabled: () => this.settings.showMarkers,
      open: (path, line, preferDeletion) => { void this.openDiff(path, line, preferDeletion); },
      select: (path, line) => this.followSelection(path, line),
    }));
    this.addSettingTab(new DiffSettingTab(this.app, this));
    const addCommand = (name: string, command: Omit<Command, 'name'>) => {
      this.addCommand({ ...command, name });
    };
    addCommand('Compare the current document with HEAD', { id: 'open-diff', checkCallback: (checking) => {
      if (!this.selectedPath || this.stopped) return false;
      if (!checking) void this.openDiff();
      return true;
    } });
    addCommand('Refresh Git diff', { id: 'refresh-diff', callback: () => { void this.refreshOpenFiles(); } });
    for (const direction of [-1, 1] as const) addCommand(direction === 1 ? 'Go to next change' : 'Go to previous change', {
      id: direction === 1 ? 'next-change' : 'previous-change',
      checkCallback: (checking) => {
        const state = this.selectedPath ? this.store.get(this.selectedPath) : undefined;
        if (this.stopped || state?.status !== 'ready' || !state.diff.hunks.length) return false;
        if (!checking) void this.moveDiff(direction);
        return true;
      },
    });
    addCommand('Toggle editor diff markers', { id: 'toggle-markers', callback: () => {
      this.settings.showMarkers = !this.settings.showMarkers;
      void this.applySettings();
    } });
    this.registerEvent(this.app.workspace.on('file-menu', (menu, file) => {
      if (file instanceof TFile && file.extension.toLowerCase() === 'md') {
        menu.addItem((item) => item.setTitle('View Git diff').setIcon(DIFF_ICON).onClick(() => { void this.openDiff(file.path); }));
      }
    }));
    this.status = this.addStatusBarItem();
    this.status.addClass('bmd-status');
    this.status.setAttribute('role', 'button');
    this.status.setAttribute('tabindex', '0');
    this.registerDomEvent(this.status, 'click', () => { void this.openDiff(); });
    this.registerDomEvent(this.status, 'keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); void this.openDiff(); }
    });
    this.register(this.store.subscribe((path) => { if (path === this.selectedPath) this.updateStatus(); }));
    this.registerEvent(this.app.workspace.on('active-leaf-change', () => this.followActiveFile()));
    this.registerEvent(this.app.workspace.on('file-open', () => this.followActiveFile()));
    this.registerEvent(this.app.workspace.on('layout-change', () => { void this.refreshOpenFiles(); }));
    this.registerEvent(this.app.workspace.on('editor-change', (_editor, info) => {
      if (info.file?.extension.toLowerCase() === 'md') this.schedule(info.file.path);
    }));
    this.registerEvent(this.app.vault.on('modify', (file) => {
      if (file instanceof TFile && file.extension.toLowerCase() === 'md' && this.trackedPaths.has(file.path)) this.schedule(file.path);
    }));
    this.registerEvent(this.app.vault.on('rename', (file, oldPath) => {
      if (this.selectedPath === oldPath) this.setSelected(file instanceof TFile && file.extension.toLowerCase() === 'md' ? file.path : undefined);
      this.forget(oldPath);
      void this.refreshOpenFiles();
    }));
    this.registerEvent(this.app.vault.on('delete', (file) => {
      if (this.selectedPath === file.path) this.setSelected(undefined);
      this.forget(file.path);
    }));
    // fork: single hook-in point for the changes list.
    this.changesController = installChanges(this, {
      calculate: background.compute,
      openDiff: (path, focus) => this.openDiff(path, undefined, false, focus),
      vaultRoot: adapter.getBasePath(),
      settings: () => this.settings,
      changesSettings: () => this.changesSettings,
      saveChangesSettings: () => this.saveChangesSettings(),
      saveCollapsedFolders: (paths) => this.saveCollapsedFolders(paths),
    });
    this.restartPolling();
    this.registerDomEvent(window, 'focus', () => { void this.refreshOpenFiles(); });
    this.app.workspace.onLayoutReady(() => {
      if (this.stopped) return;
      if (!this.selectedPath) {
        const recent = this.app.workspace.getMostRecentLeaf()?.view;
        if (recent instanceof MarkdownView && recent.file?.extension.toLowerCase() === 'md') this.setSelected(recent.file.path);
      }
      this.followActiveFile();
      void this.refreshOpenFiles();
    });
  }

  private followActiveFile(): void {
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (!view) return; // Keep the target when focus moves to the diff panel or settings.
    this.setSelected(view.file?.extension.toLowerCase() === 'md' ? view.file.path : undefined);
    if (this.selectedPath) void this.refresh(this.selectedPath, true);
  }

  private followSelection(path: string, line: number): void {
    if (this.stopped || !this.settings.followEditor || !path.toLowerCase().endsWith('.md')) return;
    const panels = this.app.workspace.getLeavesOfType(DIFF_VIEW);
    if (!panels.length) return; // Cursor motion must never open or focus a panel.
    this.setSelected(path);
    for (const leaf of panels) if (leaf.view instanceof DiffPanel) leaf.view.showLine(line);
  }

  private setSelected(path: string | undefined): void {
    if (path !== this.selectedPath) {
      this.selectedPath = path;
      this.app.workspace.getLeavesOfType(DIFF_VIEW).forEach((leaf) => {
        if (leaf.view instanceof DiffPanel) leaf.view.setFile(path);
      });
    }
    this.updateStatus();
  }

  private schedule(path: string): void {
    if (this.stopped) return;
    window.clearTimeout(this.timers.get(path));
    this.timers.set(path, window.setTimeout(() => {
      this.timers.delete(path);
      void this.refresh(path);
    }, this.settings.editDelayMs));
  }

  // fork: untracked notes diff against an empty baseline when the list shows them.
  private changesDefaults(): ChangesSettings {
    return { ...DEFAULT_CHANGES_SETTINGS, excludePatterns: [`${this.app.vault.configDir}/`] };
  }

  private untrackedBaseline(error: unknown): GitBaseline {
    if (error instanceof GitReadError && error.reason === 'untracked' && this.changesSettings.showUntracked) {
      return { content: '', head: error.head, isNew: true, untracked: true };
    }
    throw error;
  }

  private async readBaselineWithUntracked(path: string): Promise<GitBaseline> {
    try { return await this.reader.read(path); }
    catch (error) { return this.untrackedBaseline(error); }
  }

  private wrapBaselineRead(read: BaselineRead): BaselineRead {
    return async (path) => {
      try { return await read(path); }
      catch (error) { return this.untrackedBaseline(error); }
    };
  }

  private async currentContent(file: TFile): Promise<string> {
    const active = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (active?.file?.path === file.path) return active.getViewData();
    for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
      if (leaf.view instanceof MarkdownView && leaf.view.file?.path === file.path) return leaf.view.getViewData();
    }
    return this.app.vault.read(file);
  }

  private async refresh(path: string, force = false, readBaseline?: BaselineRead): Promise<void> {
    if (this.stopped) return;
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile) || file.extension.toLowerCase() !== 'md') return;
    this.trackedPaths.add(path);
    const request = Symbol();
    this.contentReads.set(path, request);
    try {
      const content = await this.currentContent(file);
      if (!this.stopped && this.contentReads.get(path) === request) await this.store.refresh(path, content, force, readBaseline);
    } catch (error) {
      if (!this.stopped && this.contentReads.get(path) === request) this.store.reportError(path, error instanceof Error ? error.message : 'Failed to read the document.');
    } finally {
      if (this.contentReads.get(path) === request) this.contentReads.delete(path);
    }
  }

  private async refreshOpenFiles(queueIfBusy = true): Promise<void> {
    if (this.stopped || !this.store) return;
    if (this.refreshing) { this.refreshQueued ||= queueIfBusy; return; }
    this.refreshing = true;
    try {
      const paths = new Set<string>();
      this.app.workspace.getLeavesOfType('markdown').forEach((leaf) => {
        if (leaf.view instanceof MarkdownView && leaf.view.file?.extension.toLowerCase() === 'md') paths.add(leaf.view.file.path);
      });
      if (this.selectedPath) paths.add(this.selectedPath);
      for (const path of this.trackedPaths) if (!paths.has(path)) this.forget(path);
      // One metadata snapshot per repository, then read each editor's latest buffer.
      const readBaseline = this.wrapBaselineRead(this.reader.batch([...paths]));
      for (const path of paths) {
        if (this.stopped) break;
        if (this.app.workspace.getLeavesOfType('markdown').some((leaf) => leaf.view instanceof MarkdownView && leaf.view.file?.path === path) || this.selectedPath === path) await this.refresh(path, true, readBaseline);
      }
    } finally {
      this.refreshing = false;
      if (this.refreshQueued && !this.stopped) {
        this.refreshQueued = false;
        void this.refreshOpenFiles();
      }
    }
  }

  private forget(path: string): void {
    window.clearTimeout(this.timers.get(path));
    this.timers.delete(path);
    this.trackedPaths.delete(path);
    this.contentReads.delete(path);
    this.store.forget(path);
  }

  private updateStatus(): void {
    if (!this.status) return;
    const state = this.selectedPath ? this.store.get(this.selectedPath) : undefined;
    const text = state?.status === 'ready'
      ? `Git +${state.diff.added} −${state.diff.deleted}`
      : state?.status === 'error'
        ? (state.reason === 'untracked' ? 'Git: untracked' : 'Git: unavailable')
        : 'Git Diff';
    this.status.setText(text);
    this.status.setAttribute('aria-label', `${text}, view diff`);
    this.status.title = state?.status === 'error' ? state.message : 'View the current document’s changes from HEAD';
  }

  async openDiff(path = this.selectedPath, line?: number, preferDeletion = false, focus = true): Promise<void> {
    if (this.stopped || !this.store) return;
    if (!path) { new Notice('Open a Markdown document first.'); return; }
    const editorView = this.app.workspace.getActiveViewOfType(MarkdownView);
    const targetLine = line ?? (editorView?.file?.path === path && editorView.getMode() === 'source' ? editorView.editor.getCursor('head').line : undefined);
    this.setSelected(path);
    let leaf = this.app.workspace.getLeavesOfType(DIFF_VIEW)[0];
    if (!leaf) {
      // Add a tab to the sidebar instead of splitting off a short pane below it.
      leaf = this.app.workspace.getRightLeaf(false) ?? this.app.workspace.getLeaf('tab');
      await leaf.setViewState({ type: DIFF_VIEW, active: focus });
    }
    if (focus || leaf.isDeferred || !leaf.view.containerEl.isShown()) await this.app.workspace.revealLeaf(leaf);
    if (this.stopped) return;
    if (leaf.view instanceof DiffPanel) {
      leaf.view.setFile(path);
      await this.refresh(path, true);
      if (targetLine !== undefined && this.selectedPath === path) leaf.view.showLine(targetLine, true, preferDeletion);
    }
  }

  private async moveDiff(direction: -1 | 1): Promise<void> {
    if (!this.app.workspace.getLeavesOfType(DIFF_VIEW).length) await this.openDiff();
    const panel = this.app.workspace.getLeavesOfType(DIFF_VIEW)[0]?.view;
    if (!this.stopped && panel instanceof DiffPanel) panel.move(direction);
  }

  private async navigate(path: string, line: number, focus = true, center = false): Promise<void> {
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) { new Notice('The document was moved or deleted.'); return; }
    const matches = this.app.workspace.getLeavesOfType('markdown').filter((candidate) => matchesMarkdown(candidate, path));
    const recent = this.app.workspace.getMostRecentLeaf();
    const leaf = matches.find((candidate) => candidate === recent && candidate.view.containerEl.isShown())
      ?? matches.find((candidate) => candidate.view.containerEl.isShown())
      ?? matches[0] ?? this.app.workspace.getLeaf('tab');
    if (leaf.isDeferred) await leaf.loadIfDeferred();
    if (this.stopped) return;
    if (!focus && leaf.view instanceof MarkdownView && leaf.view.file?.path === path && leaf.view.containerEl.isShown()) {
      revealSourceLine(leaf, leaf.view, line, center);
      return;
    }
    await leaf.openFile(file, { active: focus, eState: { line } });
    if (this.stopped) return;
    leaf.setEphemeralState({ line });
    await this.app.workspace.revealLeaf(leaf);
    if (center && !this.stopped && leaf.view instanceof MarkdownView && leaf.view.file?.path === path) revealSourceLine(leaf, leaf.view, line, true);
  }

  private confirmRevert(snapshot: ReadyDiffState, change: LineChange): void {
    this.revertModal?.close();
    this.revertModal = new RevertChangeModal(this.app, snapshot.path, change, (signal) => this.revertChange(snapshot, change, signal));
    this.revertModal.open();
  }

  private async revertChange(snapshot: ReadyDiffState, change: LineChange, signal: AbortSignal): Promise<void> {
    try {
      signal.throwIfAborted();
      const file = this.app.vault.getAbstractFileByPath(snapshot.path);
      const adapter = this.app.vault.adapter;
      if (!(file instanceof TFile) || !(adapter instanceof FileSystemAdapter)) throw new PluginError('The document was moved or deleted and cannot be restored.');
      const leaf = this.app.workspace.getLeavesOfType('markdown').find((candidate) => candidate.view instanceof MarkdownView && candidate.view.file?.path === snapshot.path && candidate.view.getMode() === 'source' && candidate.view.containerEl.isShown());
      const view = leaf?.view;
      if (!leaf || !(view instanceof MarkdownView)) throw new PluginError('Open this document in source mode or Live Preview before restoring a change.');
      const editor = view.editor;
      await executeChangeRevert(snapshot, change,
        () => readGitBaseline(adapter.getBasePath(), snapshot.path, this.settings.gitPath, signal, this.settings),
        {
          getValue: () => {
            if (this.stopped || view.file?.path !== snapshot.path || view.getMode() !== 'source') throw new PluginError('The document or mode changed. Select the change again.');
            const current = editor.getValue();
            if (normalizeText(current) !== normalizeText(view.getViewData())) throw new PluginError('The editor is not synchronized. Switch to editing mode and try again.');
            return current;
          },
          apply: (edits) => editor.transaction({
            changes: edits.map((edit) => ({ from: editor.offsetToPos(edit.from), to: editor.offsetToPos(edit.to), text: edit.text })),
            selection: { from: editor.offsetToPos(edits[0]!.from) },
          }, 'better-md-diff.revert'),
        }, signal);
      // A distinct editor transaction preserves undo; Git's index is never touched.
      this.revertModal?.close();
      leaf.setEphemeralState({ line: Math.min(change.from, view.getViewData().split('\n').length - 1) });
      new Notice('Change restored. Press Ctrl/Cmd+Z in the source editor to undo.');
    } finally {
      if (!this.stopped) await this.refresh(snapshot.path, true);
    }
  }

  private restartPolling(): void {
    window.clearInterval(this.gitPollTimer);
    if (!this.stopped) this.gitPollTimer = window.setInterval(() => {
      if (this.stopped || activeDocument.visibilityState === 'hidden') return;
      if (this.settings.showMarkers || this.app.workspace.getLeavesOfType(DIFF_VIEW).length) {
        void this.refreshOpenFiles(false);
      } else if (this.selectedPath && this.status?.isConnected && !this.refreshing && !this.contentReads.has(this.selectedPath)) {
        void this.refresh(this.selectedPath, true);
      }
    }, this.settings.gitPollSeconds * 1000);
  }

  async applySettings(): Promise<void> {
    this.settings = normalizeSettings(this.settings);
    // fork: keep the changes list settings alongside upstream settings.
    await this.saveData({ ...this.settings, changes: this.changesSettings });
    if (this.stopped) return;
    this.changesController?.requestRefresh();
    this.restartPolling();
    await this.store.updatePresentation(this.settings.contextLines, this.settings);
    if (this.stopped) return;
    if (this.appliedReadSettings.gitPath !== this.settings.gitPath || this.appliedReadSettings.maxFileMiB !== this.settings.maxFileMiB || this.appliedReadSettings.maxLines !== this.settings.maxLines) {
      this.appliedReadSettings = { ...this.settings };
      this.revertModal?.close();
      this.reader.dispose();
      const adapter = this.app.vault.adapter;
      if (!(adapter instanceof FileSystemAdapter)) return;
      this.reader = new GitBaselineReader(adapter.getBasePath(), this.settings.gitPath, this.settings);
      this.contentReads.clear();
      for (const path of this.trackedPaths) this.store.forget(path);
      await this.refreshOpenFiles();
    }
  }

  // fork: tree collapse state is saved without triggering a Git refresh.
  async saveCollapsedFolders(paths: string[]): Promise<void> {
    this.changesSettings = { ...this.changesSettings, collapsedFolders: paths };
    await this.saveData({ ...this.settings, changes: this.changesSettings });
  }

  // fork: persist the changes list settings through the same data.json document.
  async saveChangesSettings(): Promise<void> {
    this.changesSettings = normalizeChangesSettings(this.changesSettings, this.changesDefaults());
    await this.saveData({ ...this.settings, changes: this.changesSettings });
    if (this.stopped) return;
    if (this.appliedShowUntracked !== this.changesSettings.showUntracked) {
      this.appliedShowUntracked = this.changesSettings.showUntracked;
      void this.refreshOpenFiles();
    }
    this.changesController?.requestRefresh();
  }

  onunload(): void {
    this.stopped = true;
    this.reader?.dispose();
    window.clearInterval(this.gitPollTimer);
    this.revertModal?.close();
    for (const timer of this.timers.values()) window.clearTimeout(timer);
    this.timers.clear();
    this.contentReads.clear();
  }
}
