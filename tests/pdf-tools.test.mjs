import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createBrowserTools } from '../src/browser-tools.mjs';
import { registerIsolation } from './test-isolation.mjs';

function fakeBroker() {
  return {
    agentTabIds: new Set(),
    calls: [],
    status: () => ({ connected: false, attachedTabs: [] }),
    request(method, params) {
      this.calls.push({ method, params });
      return Promise.resolve({ method, params });
    },
  };
}

test('browser_pdf_merge, split, bookmarks and attachments process real PDFs', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-pdf-tools-' });
  const dir = iso.root;
  const tools = iso.trackTools(createBrowserTools(fakeBroker(), iso.toolOptions({
    audit: false,
    env: { HERMES_BROWSER_INPUT_ROOT: dir, HERMES_BROWSER_OUTPUT_ROOT: dir },
  })));
  const { PDFDocument } = await import('pdf-lib');
  const makePdf = async (name) => {
    const doc = await PDFDocument.create();
    doc.addPage();
    const file = path.join(dir, name);
    await writeFile(file, await doc.save());
    return file;
  };
  const first = await makePdf('first.pdf');
  const second = await makePdf('second.pdf');

  await assert.rejects(() => tools.get('browser_pdf_merge').handler({ files: [], output: path.join(dir, 'out.pdf'), confirm: true }), /file/);

  const merged = await tools.get('browser_pdf_merge').handler({ files: [first, second], output: path.join(dir, 'out.pdf'), confirm: true });
  assert.equal(merged.files, 2);
  assert.ok(merged.bytes > 0);
  assert.ok(merged.pages >= 2, 'merge should preserve both pages');

  const split = await tools.get('browser_pdf_split').handler({ pdf: path.join(dir, 'out.pdf'), ranges: ['1', '2'], output_dir: path.join(dir, 'split'), confirm: true });
  assert.equal(split.files.length, 2);
  assert.ok(split.files.every((file) => file.pages === 1));

  const bookmarked = await tools.get('browser_pdf_bookmarks').handler({
    pdf: path.join(dir, 'out.pdf'),
    output: path.join(dir, 'bookmarked.pdf'),
    confirm: true,
    outline: [{ title: 'One', page: 1, children: [{ title: 'Two', page: 2 }] }],
  });
  assert.equal(bookmarked.outline, 2);
  assert.ok(bookmarked.bytes > 0);
  const { PDFDocument: PDFDoc2, PDFName } = await import('pdf-lib');
  const reloaded = await PDFDoc2.load(await readFile(bookmarked.path));
  const outlinesRef = reloaded.catalog.get(PDFName.of('Outlines'));
  const outlinesDict = reloaded.context.lookup(outlinesRef);
  assert.equal(outlinesDict.get(PDFName.of('Count')).toString(), '2');
  const firstItem = reloaded.context.lookup(outlinesDict.get(PDFName.of('First')));
  assert.equal(firstItem.get(PDFName.of('Title')).toString(), '(One)');
  const firstChild = reloaded.context.lookup(firstItem.get(PDFName.of('First')));
  assert.equal(firstChild.get(PDFName.of('Title')).toString(), '(Two)');
  await assert.rejects(() => tools.get('browser_pdf_bookmarks').handler({
    pdf: path.join(dir, 'out.pdf'),
    output: path.join(dir, 'bad-bookmarks.pdf'),
    confirm: true,
    outline: [{ title: 'Out of range', page: 99 }],
  }), /outside the document/);

  const attached = await tools.get('browser_pdf_attachments').handler({
    pdf: path.join(dir, 'out.pdf'),
    output: path.join(dir, 'attached.pdf'),
    confirm: true,
    attachments: [{ name: 'note.txt', path: first }],
  });
  assert.equal(attached.attachments, 1);
  assert.ok(attached.bytes > 0);
});
