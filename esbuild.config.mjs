import * as esbuild from 'esbuild';
import { resolve } from 'node:path';
import { mkdir, copyFile, readFile } from 'node:fs/promises';

const production = process.argv.includes('production');
const context = await esbuild.context({
  entryPoints: ['src/main.ts'],
  bundle: true,
  plugins: [{
    name: 'embedded-diff-worker',
    setup(build) {
      build.onResolve({ filter: /^bmd:diff-worker$/ }, () => ({ path: 'diff-worker', namespace: 'bmd-worker' }));
      build.onLoad({ filter: /^diff-worker$/, namespace: 'bmd-worker' }, async () => {
        const worker = await esbuild.build({ entryPoints: ['src/diff-worker.ts'], bundle: true, write: false, minify: production,
          platform: 'browser', format: 'esm', target: 'es2022', metafile: true });
        return { contents: `export default ${JSON.stringify(worker.outputFiles[0].text)};`, loader: 'js',
          watchFiles: Object.keys(worker.metafile.inputs).map(path => resolve(path)) };
      });
    },
  }],
  external: ['obsidian', 'electron', '@codemirror/*', '@lezer/*'],
  platform: 'node',
  format: 'cjs',
  target: 'es2022',
  outfile: 'main.js',
  sourcemap: production ? false : 'inline',
  logLevel: 'info',
  banner: { js: `/*! Uncommitted\n${await readFile('LICENSE', 'utf8')}\nBundled dependency: diff\n${await readFile('node_modules/diff/LICENSE', 'utf8')}\n*/` },
});

if (production) {
  await context.rebuild();
  await context.dispose();
  await mkdir('dist/uncommitted', { recursive: true });
  for (const file of ['main.js', 'manifest.json', 'styles.css']) {
    await copyFile(file, `dist/uncommitted/${file}`);
  }
} else {
  await context.watch();
}
