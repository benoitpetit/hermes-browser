import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractLinkDestinations, validateMarkdownLinks } from './markdown-links.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function collect(directory, prefix = '') {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...await collect(path.join(directory, entry.name), relative));
    else if (entry.isFile() && entry.name.endsWith('.md')) files.push(relative);
  }
  return files;
}

const rootFiles = (await readdir(root, { withFileTypes: true }))
  .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
  .map((entry) => entry.name);
const files = [
  ...rootFiles,
  ...await collect(path.join(root, 'docs'), 'docs'),
  ...await collect(path.join(root, 'skills'), 'skills'),
].sort();
const documents = new Map(await Promise.all(files.map(async (file) => [file, await import('node:fs/promises').then(({ readFile }) => readFile(path.join(root, file), 'utf8'))])));
const linkCount = files.reduce((total, file) => total + extractLinkDestinations(documents.get(file)).length, 0);
const problems = await validateMarkdownLinks(root, files);
if (problems.length > 0) {
  for (const problem of problems) console.error(`FAIL ${problem}`);
  console.error(`Markdown link check failed: ${problems.length} problem(s) across ${files.length} files.`);
  process.exitCode = 1;
} else {
  console.log(`Markdown links OK: ${files.length} files, ${linkCount} inline links; local files and anchors verified.`);
}
