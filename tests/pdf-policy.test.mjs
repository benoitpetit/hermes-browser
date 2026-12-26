import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, stat, truncate, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createBrowserTools } from '../src/browser-tools.mjs';
import { registerIsolation } from './test-isolation.mjs';

const MiB = 1024 * 1024;

async function fixture(t) {
  const iso = registerIsolation(t, { prefix: 'hermes-pdf-policy-' });
  const home = iso.root;
  const root = path.join(home, 'inputs');
  const outside = path.join(home, 'outside');
  await mkdir(root);
  await mkdir(outside);
  const broker = {
    agentTabIds: new Set(),
    status: () => ({ connected: false, attachedTabs: [] }),
    request: async () => { throw new Error('PDF policy tests should not call the browser broker'); },
  };
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({
    env: { HERMES_BROWSER_INPUT_ROOT: root, HERMES_BROWSER_OUTPUT_ROOT: root },
  })));
  const makePdf = async (directory, name, pages = 1) => {
    const { PDFDocument } = await import('pdf-lib');
    const document = await PDFDocument.create();
    for (let index = 0; index < pages; index += 1) document.addPage();
    const file = path.join(directory, name);
    await writeFile(file, await document.save());
    return file;
  };
  return { home, root, outside, tools, makePdf };
}

test('SEC-04 PDF tools require confirmation and allow a confirmed fixture', async (t) => {
  const { root, tools, makePdf } = await fixture(t);
  const source = await makePdf(root, 'source.pdf');
  const output = path.join(root, 'merged.pdf');

  await assert.rejects(
    tools.get('browser_pdf_merge').handler({ files: [source], output }),
    /confirm/i,
  );
  const result = await tools.get('browser_pdf_merge').handler({ files: [source], output, confirm: true });
  assert.equal(result.pages, 1);
  assert.ok(result.bytes > 0);
});

test('SEC-04 PDF attachments reject an outside-root synthetic secret before output', async (t) => {
  const { root, outside, tools, makePdf } = await fixture(t);
  const source = await makePdf(root, 'source.pdf');
  const attachment = path.join(outside, 'canary.txt');
  const output = path.join(root, 'attached.pdf');
  await writeFile(attachment, 'HERMES_SYNTHETIC_CANARY_NOT_A_REAL_SECRET');

  await assert.rejects(
    tools.get('browser_pdf_attachments').handler({
      pdf: source,
      output,
      attachments: [{ name: 'canary.txt', path: attachment }],
      confirm: true,
    }),
    /outside the allowed input roots/i,
  );
  await assert.rejects(stat(output), { code: 'ENOENT' });
});

test('SEC-04 PDF tools reject 501 pages and oversized sparse inputs', async (t) => {
  const { root, tools, makePdf } = await fixture(t);
  const tooManyPages = await makePdf(root, 'pages-501.pdf', 501);
  await assert.rejects(
    tools.get('browser_pdf_split').handler({
      pdf: tooManyPages,
      ranges: ['1'],
      output_dir: path.join(root, 'split'),
      confirm: true,
    }),
    /500 pages|page.*500/i,
  );

  const oversized = path.join(root, 'oversized.pdf');
  await writeFile(oversized, '%PDF-1.4\n% synthetic sparse fixture\n');
  await truncate(oversized, 50 * MiB + 1);
  await assert.rejects(
    tools.get('browser_pdf_merge').handler({
      files: [oversized],
      output: path.join(root, 'oversized-output.pdf'),
      confirm: true,
    }),
    /exceeds the 52428800-byte limit/i,
  );
});

test('SEC-04 PDF audit entries omit local input paths', async (t) => {
  const { home, root, tools, makePdf } = await fixture(t);
  const first = await makePdf(root, 'first.pdf');
  const second = await makePdf(root, 'second.pdf');
  await tools.get('browser_pdf_merge').handler({
    files: [first, second],
    output: path.join(root, 'merged.pdf'),
    confirm: true,
  });

  const auditText = await readFile(path.join(home, 'audit', 'audit.jsonl'), 'utf8');
  assert.equal(auditText.includes(first), false);
  assert.equal(auditText.includes(second), false);
});
