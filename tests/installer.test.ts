import { spawnSync } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';

it('installs into the chosen configuration folder and stops on a conflicting plugin', async () => {
  const root = await mkdtemp(join(tmpdir(), 'uncommitted-install-'));
  const vault = join(root, 'vault');
  const source = join(root, 'dist', 'uncommitted');
  const folder = join(vault, '.custom');
  const enabled = join(folder, 'community-plugins.json');
  const install = async (config = '.custom') => {
    const log = join(root, 'install.log');
    const fd = openSync(log, 'w');
    try {
      const result = spawnSync(process.execPath, [resolve('scripts/install-to-vault.mjs')], {
        cwd: root, env: { ...process.env, OBSIDIAN_VAULT: vault, OBSIDIAN_CONFIG_DIR: config },
        stdio: ['ignore', 'ignore', fd], windowsHide: true,
      });
      if (result.error) throw result.error;
      if (result.status !== 0) throw new Error(await readFile(log, 'utf8'));
    } finally { closeSync(fd); }
  };
  try {
    await mkdir(folder, { recursive: true });
    await mkdir(source, { recursive: true });
    for (const file of ['main.js', 'manifest.json', 'styles.css']) await writeFile(join(source, file), file);
    await expect(install('..')).rejects.toThrow('single folder');
    await writeFile(enabled, '["better-md-diff"]');
    await expect(install()).rejects.toThrow('Better MD Diff');
    const target = join(folder, 'plugins', 'uncommitted', 'main.js');
    await expect(readFile(target)).rejects.toMatchObject({ code: 'ENOENT' });
    await writeFile(enabled, '[]');
    await install();
    expect(await readFile(target, 'utf8')).toBe('main.js');
  } finally { await rm(root, { recursive: true, force: true }); }
});
