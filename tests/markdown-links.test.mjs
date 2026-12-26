import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  collectHeadingSlugs,
  extractLinkDestinations,
  slugifyGithub,
  validateMarkdownLinks,
} from '../scripts/markdown-links.mjs';

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'hermes-markdown-links-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'docs'), { recursive: true });
  await writeFile(path.join(root, 'README.md'), [
    '# Title',
    '',
    '## Releases and updates',
    '',
    '## Releases and updates',
    '',
    '[valid](docs/guide.md#install-step)',
    '[same](#releases-and-updates-1)',
    '[external](https://example.invalid/not-checked)',
    '',
    '```md',
    '[ignored](missing.md#nope)',
    '```',
  ].join('\n'));
  await writeFile(path.join(root, 'docs/guide.md'), '# Guide\n\n## Install step\n\n[home](../README.md#title)\n');
  return root;
}

test('DOC-02 Markdown slug and link extraction handle duplicates and fenced code', () => {
  assert.equal(slugifyGithub('SEC-13 — Pairing DOM'), 'sec-13--pairing-dom');
  assert.deepEqual(collectHeadingSlugs('# Title\n## Title\n## Title'), ['title', 'title-1', 'title-2']);
  const links = extractLinkDestinations('[a](docs/a.md#x)\n```\n[ignored](bad.md)\n```\n![image](img.png)');
  assert.deepEqual(links, ['docs/a.md#x', 'img.png']);
});

test('DOC-02 Markdown validator accepts real relative files and anchors', async (t) => {
  const root = await fixture(t);
  assert.deepEqual(await validateMarkdownLinks(root, ['README.md', 'docs/guide.md']), []);
});

test('DOC-02 Markdown validator reports missing files, anchors, and root escapes', async (t) => {
  const root = await fixture(t);
  await writeFile(path.join(root, 'docs/bad.md'), [
    '[missing](absent.md)',
    '[anchor](guide.md#absent-anchor)',
    '[escape](../../outside.md)',
  ].join('\n'));
  const problems = await validateMarkdownLinks(root, ['docs/bad.md']);
  assert.ok(problems.some((problem) => /absent\.md/.test(problem) && /does not exist|missing/i.test(problem)));
  assert.ok(problems.some((problem) => /absent-anchor/.test(problem)));
  assert.ok(problems.some((problem) => /outside|escape/i.test(problem)));
});
