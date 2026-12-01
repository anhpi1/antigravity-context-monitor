import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distDir = path.join(rootDir, 'dist');

await fs.mkdir(distDir, { recursive: true });

// 1. Bundle client UI JS and inline into a single self-contained HTML file
const uiBuild = await esbuild.build({
  entryPoints: [path.join(rootDir, 'src', 'app.mjs')],
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: 'es2022',
  minify: true,
  write: false,
});

const uiCode = uiBuild.outputFiles[0].text;
const htmlTemplate = await fs.readFile(path.join(rootDir, 'src', 'app.html'), 'utf8');
const finalHtml = htmlTemplate.replace(
  '<!--__INLINE_SCRIPT__-->',
  () => `<script>\n${uiCode}\n</script>`
);
await fs.writeFile(path.join(distDir, 'app.html'), finalHtml, 'utf8');

// 2. Bundle MCP server into a single ESM file for fast startup
await esbuild.build({
  entryPoints: [path.join(rootDir, 'src', 'server.mjs')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  outfile: path.join(distDir, 'server.mjs'),
  banner: {
    js: `import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);`,
  },
});

console.log('Built dist/app.html and dist/server.mjs');
