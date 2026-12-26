import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { browser, expect } from '@wdio/globals';
import { describe, it } from 'mocha';

describe('Uncommitted E2E', function () {
  it('loads the uncommitted plugin cleanly', async function () {
    const enabled = await browser.executeObsidian(({ app }) => {
      const plugins = (app as unknown as { plugins: { enabledPlugins: Set<string> } }).plugins;
      return plugins.enabledPlugins.has('uncommitted');
    });
    expect(enabled).toBe(true);
  });

  it('opens the changes list view gracefully even in a non-git vault', async function () {
    await browser.executeObsidianCommand('uncommitted:open-changes-list');

    await browser.waitUntil(
      async () =>
        browser.executeObsidian(({ app }) => {
          return app.workspace.getLeavesOfType('uncommitted-changes-view').length > 0;
        }),
      { timeout: 10_000, timeoutMsg: 'Expected uncommitted-changes-view leaf to open' },
    );

    const viewText = await browser.executeObsidian(({ app }) => {
      const leaf = app.workspace.getLeavesOfType('uncommitted-changes-view')[0];
      return leaf?.view.containerEl.textContent ?? '';
    });
    expect(viewText.length).toBeGreaterThan(0);
  });

  it('toggles editor diff markers via command', async function () {
    const before = await browser.executeObsidian(({ app }) => {
      const plugin = (app as unknown as { plugins: { plugins: Record<string, { settings: { showMarkers: boolean } }> } }).plugins.plugins['uncommitted'];
      return plugin?.settings.showMarkers;
    });

    await browser.executeObsidianCommand('uncommitted:toggle-markers');

    const after = await browser.executeObsidian(({ app }) => {
      const plugin = (app as unknown as { plugins: { plugins: Record<string, { settings: { showMarkers: boolean } }> } }).plugins.plugins['uncommitted'];
      return plugin?.settings.showMarkers;
    });
    expect(typeof before).toBe('boolean');
    expect(after).toBe(!before);
  });

  it('compares a renamed note against the original line in an isolated Git vault', async function () {
    this.timeout(120_000);
    const vault = await mkdtemp(join(tmpdir(), 'uncommitted-e2e-'));
    const git = (...args: string[]) => promisify(execFile)('git', args, { cwd: vault, windowsHide: true });
    try {
      await git('init', '-q');
      await writeFile(join(vault, 'before.md'), 'Keep this line\nOld text\nAnother line\n');
      await git('add', 'before.md');
      await git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Fixture');
      await git('mv', 'before.md', 'after.md');
      await writeFile(join(vault, 'after.md'), 'Keep this line\nNew text\nAnother line\n');
      await browser.reloadObsidian({ vault, copy: true });
      await browser.executeObsidianCommand('uncommitted:open-changes-list');
      await browser.executeObsidianCommand('uncommitted:refresh-changes-list');
      await browser.waitUntil(() => browser.executeObsidian(() =>
        !!document.querySelector('.unc-row[data-path="after.md"] .unc-status-r')),
      { timeout: 15_000, timeoutMsg: 'Expected a renamed file in the changes list' });
      await browser.executeObsidian(() => {
        document.querySelector<HTMLElement>('.unc-row[data-path="after.md"]')!.click();
      });
      await browser.waitUntil(() => browser.executeObsidian(() =>
        document.querySelector('.bmd-stat-added')?.textContent === '+1' &&
        document.querySelector('.bmd-stat-deleted')?.textContent === '−1'),
      { timeout: 15_000, timeoutMsg: 'Expected one changed line from the background worker' });
      const rows = await browser.executeObsidian(() =>
        Array.from(document.querySelectorAll('.bmd-row-text'), (row) => row.textContent));
      expect(rows).toContain('Old text');
      expect(rows).toContain('New text');
    } finally {
      await rm(vault, { recursive: true, force: true, maxRetries: 3 });
    }
  });
});
