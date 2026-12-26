import { afterEach, describe, expect, it, vi } from 'vitest';
import type { App, PluginManifest } from 'obsidian';

const notice = vi.hoisted(() => vi.fn());
vi.mock('obsidian', () => ({
  Component: class {}, Plugin: class {}, PluginSettingTab: class {}, ItemView: class {}, Modal: class {},
  FileSystemAdapter: class {}, Notice: class { constructor(message: string) { notice(message); } },
}));
vi.mock('../src/editor', () => ({}));
vi.mock('bmd:diff-worker', () => ({ default: '' }));

import Uncommitted from '../src/main';
import { FileSystemAdapter } from 'obsidian';

function setup() {
  const plugin = new Uncommitted({} as App, {} as PluginManifest);
  const registerView = vi.fn(() => { throw new Error('Attempting to register an existing view type'); });
  const workspace = { getLeavesOfType: vi.fn((): unknown[] => []) };
  Object.assign(plugin, {
    app: { vault: { adapter: Object.create(FileSystemAdapter.prototype), configDir: '.config' }, workspace },
    loadData: async () => ({}), registerView,
  });
  return { plugin, registerView, workspace };
}

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); notice.mockClear(); });

describe('plugin lifecycle', () => {
  it('explains a conflicting view before starting readers or a worker', async () => {
    const { plugin } = setup();
    await plugin.onload();
    expect(notice).toHaveBeenCalledWith(expect.stringContaining('Disable Better MD Diff'));
    expect(plugin.store).toBeUndefined();
  });

  it('does not resume registration if unloaded during settings loading', async () => {
    vi.stubGlobal('window', globalThis);
    const { plugin, registerView } = setup();
    const loading = plugin.onload();
    plugin.onunload();
    await loading;
    expect(registerView).not.toHaveBeenCalled();
  });

  it('polls only an active status item with no markers or panel and skips hidden windows', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('window', globalThis);
    const doc = { visibilityState: 'visible' };
    vi.stubGlobal('activeDocument', doc);
    const { plugin, workspace } = setup();
    plugin.settings.showMarkers = false;
    const refresh = vi.fn(), refreshOpenFiles = vi.fn();
    const status = { isConnected: false };
    Object.assign(plugin, { selectedPath: 'a.md', status, refresh, refreshOpenFiles });
    plugin['restartPolling']();
    await vi.advanceTimersByTimeAsync(5000);
    expect(refresh).not.toHaveBeenCalled();
    status.isConnected = true;
    await vi.advanceTimersByTimeAsync(5000);
    expect(refresh).toHaveBeenCalledWith('a.md', true);
    expect(refreshOpenFiles).not.toHaveBeenCalled();
    workspace.getLeavesOfType.mockReturnValue([{}]);
    await vi.advanceTimersByTimeAsync(5000);
    expect(refreshOpenFiles).toHaveBeenCalledTimes(1);
    doc.visibilityState = 'hidden';
    await vi.advanceTimersByTimeAsync(5000);
    plugin.onunload();
    doc.visibilityState = 'visible';
    await vi.advanceTimersByTimeAsync(5000);
    expect(refreshOpenFiles).toHaveBeenCalledTimes(1);
  });
});
