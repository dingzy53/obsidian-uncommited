import { MarkdownView, type App, type TFile, type WorkspaceLeaf } from 'obsidian';
import type { ChangedFile } from './types';

/** Extensions Obsidian can display in a normal tab. */
export const DISPLAYABLE_EXTENSIONS = new Set([
  'canvas', 'base', 'pdf', 'png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'bmp', 'avif',
  'mp3', 'wav', 'm4a', 'ogg', 'flac', 'webm', 'mp4', 'mov', 'mkv',
]);

export interface OpenChangedFileHost {
  app: App;
  openDiff(path: string, focus?: boolean): Promise<void>;
  openPlainDiff(path: string, focus?: boolean): Promise<void>;
}

function extension(path: string): string {
  const dot = path.lastIndexOf('.');
  return dot < 0 ? '' : path.slice(dot + 1).toLowerCase();
}

export function matchesMarkdown(leaf: WorkspaceLeaf, path: string): boolean {
  if (leaf.view instanceof MarkdownView) return leaf.view.file?.path === path;
  return leaf.isDeferred && leaf.getViewState().state?.file === path;
}

async function revealOrOpenMarkdown(app: App, file: TFile, focus: boolean): Promise<void> {
  const existing = app.workspace.getLeavesOfType('markdown').find((leaf) => matchesMarkdown(leaf, file.path));
  if (existing) {
    if (focus || existing.isDeferred || !existing.view.containerEl.isShown()) await app.workspace.revealLeaf(existing);
    return;
  }
  await app.workspace.getLeaf(false).openFile(file, { active: focus });
}

/**
 * Click routing: Markdown opens the note and the upstream Better MD Diff panel,
 * displayable files open a tab plus the plain diff, and everything else
 * (deleted files, JSON, CSS, …) only opens the plain diff.
 */
export async function openChangedFile(file: ChangedFile, host: OpenChangedFileHost, options?: { focus?: boolean }): Promise<void> {
  const focus = options?.focus ?? true;
  const target = file.status === 'D' ? null : host.app.vault.getFileByPath(file.path);
  if (target && extension(file.path) === 'md') {
    await revealOrOpenMarkdown(host.app, target, focus);
    await host.openDiff(file.path, focus);
    return;
  }
  if (target && DISPLAYABLE_EXTENSIONS.has(extension(file.path))) {
    await host.app.workspace.getLeaf(false).openFile(target, { active: focus });
  }
  await host.openPlainDiff(file.path, focus);
}
