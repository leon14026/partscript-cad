import { copyFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { zipSync } from 'fflate';

const archive = {};
const releasePaths = ['index.html', 'package.json', 'package-lock.json', 'tsconfig.json', 'vite.config.ts',
  'README.md', 'CLAUDE.md', 'LICENSE', '.gitignore', '.github', 'docs', 'public', 'src', 'scripts', 'test'];

async function add(path) {
  const entries = await readdir(path, { withFileTypes: true }).catch((error) => {
    if (error.code === 'ENOTDIR') return null;
    throw error;
  });
  if (entries) {
    for (const entry of entries) await add(`${path}/${entry.name}`);
  } else {
    archive[`partscript-cad/${path}`] = await readFile(path);
  }
}

for (const path of releasePaths) await add(path);
await mkdir('dist/source', { recursive: true });
await writeFile('dist/source/partscript-cad-source.zip', zipSync(archive, { level: 6 }));

const lock = JSON.parse(await readFile('package-lock.json', 'utf8'));
const notices = [];
// Runtime packages whose npm tarball has no license file. Their texts are in public/licenses and NOTICES.txt names them.
const coveredInNotices = { 'occt-wasm': ['occt-wasm-MIT.txt', 'OCCT-LGPL-2.1.txt', 'OCCT-LGPL-exception.txt'] };
const missing = [];
for (const [path, info] of Object.entries(lock.packages)) {
  if (!path.startsWith('node_modules/') || info.dev) continue;
  const name = path.split('node_modules/').at(-1);
  const files = await readdir(path);
  const texts = files.filter((file) => /^(?:licen[cs]e|copying|notice)(?:\.[a-z0-9]+)?$/i.test(file));
  for (const file of texts) notices.push(`${name} ${info.version} (${file})\n\n${await readFile(join(path, file), 'utf8')}`);
  if (texts.length) continue;
  if (!coveredInNotices[name]) { missing.push(`${name} ${info.version}`); continue; }
  for (const file of coveredInNotices[name]) await readFile(join('public/licenses', file));   // fails the build if a text was removed
}
// A package with no license text would go out without the notice its license asks for, so the build stops.
if (missing.length) throw new Error(`No license file shipped for: ${missing.join(', ')}. Add its license text to public/licenses, name it in NOTICES.txt and in coveredInNotices.`);

await copyFile('LICENSE', 'dist/licenses/GPL-3.0.txt');
await writeFile('dist/licenses/npm-licenses.txt', notices.join('\n\n----------------------------------------\n\n'));
