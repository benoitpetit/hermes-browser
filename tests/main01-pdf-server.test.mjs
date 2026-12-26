import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync } from 'node:fs';
import { readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createPdfToolDefinitions } from '../src/pdf-tools.mjs';
import { createBrowserTools } from '../src/browser-tools.mjs';
import { expectedTools } from '../scripts/expected-tools.mjs';
import { registerIsolation } from './test-isolation.mjs';

const browserAction = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
const destructiveAction = { ...browserAction, destructiveHint: true };

function fakeBroker(respond, { attachedTabId = null } = {}) {
  return {
    agentTabIds: new Set(attachedTabId == null ? [] : [attachedTabId]),
    calls: [],
    status: () => (attachedTabId == null
      ? { connected: false, attachedTabs: [] }
      : { connected: true, attachedTabs: [{ id: attachedTabId }] }),
    async request(method, params, timeoutMs, options) {
      this.calls.push({ method, params, timeoutMs, options });
      if (method === 'browser.tabs') {
        return attachedTabId == null ? [] : [{ id: attachedTabId, attached: true, selected: true, url: 'https://example.test/', title: 'PDF', target_id: `TARGET-${attachedTabId}` }];
      }
      if (respond) return respond(method, params);
      return { method, params };
    },
  };
}

test('MAIN-01 PDF server slice preserves ordered schemas and annotations', () => {
  const broker = fakeBroker();
  const definitions = createPdfToolDefinitions({ browserAction, destructiveAction, broker, settings: { env: {} } });
  const names = ['browser_pdf', 'browser_pdf_merge', 'browser_pdf_split', 'browser_pdf_bookmarks', 'browser_pdf_attachments'];
  assert.deepEqual(definitions.map(([name]) => name), names);
  assert.deepEqual(definitions.map(([name]) => name), expectedTools.slice(92, 97));
  assert.deepEqual(names.map((name) => expectedTools.indexOf(name)), [92, 93, 94, 95, 96]);
  const byName = new Map(definitions);
  assert.equal(byName.get('browser_pdf').annotations, browserAction);
  for (const name of names.slice(1)) assert.equal(byName.get(name).annotations, destructiveAction, `${name} keeps the destructiveAction annotation identity`);

  const pdf = byName.get('browser_pdf').inputSchema;
  assert.equal(pdf.safeParse({ tab_id: 1 }).success, true);
  assert.equal(pdf.safeParse({}).success, false, 'tab_id is required');
  assert.equal(pdf.safeParse({ tab_id: 0 }).success, false);
  assert.equal(pdf.safeParse({ tab_id: 1.5 }).success, false);
  assert.equal(pdf.safeParse({ tab_id: 1, scale: 0.05 }).success, false);
  assert.equal(pdf.safeParse({ tab_id: 1, scale: 3.5 }).success, false);
  assert.equal(pdf.safeParse({ tab_id: 1, paper_width: 25 }).success, false);
  assert.equal(pdf.safeParse({ tab_id: 1, page_range: 'x'.repeat(201) }).success, false);

  const merge = byName.get('browser_pdf_merge').inputSchema;
  assert.equal(merge.safeParse({ files: ['a.pdf'], output: 'o.pdf', confirm: true }).success, true);
  assert.equal(merge.safeParse({ files: ['a.pdf'], output: 'o.pdf' }).success, false, 'confirm:true is required by the schema');
  assert.equal(merge.safeParse({ files: [], output: 'o.pdf', confirm: true }).success, false);
  assert.equal(merge.safeParse({ files: new Array(51).fill('a.pdf'), output: 'o.pdf', confirm: true }).success, false);

  const split = byName.get('browser_pdf_split').inputSchema;
  assert.equal(split.safeParse({ pdf: 'a.pdf', ranges: ['1-2'], confirm: true }).success, true);
  assert.equal(split.safeParse({ pdf: 'a.pdf', ranges: [], confirm: true }).success, false);
  assert.equal(split.safeParse({ pdf: 'a.pdf', ranges: ['1'] }).success, false);

  const bookmarks = byName.get('browser_pdf_bookmarks').inputSchema;
  assert.equal(bookmarks.safeParse({ pdf: 'a.pdf', output: 'o.pdf', outline: [{ title: 't', page: 1 }], confirm: true }).success, true);
  assert.equal(bookmarks.safeParse({ pdf: 'a.pdf', output: 'o.pdf', outline: [], confirm: true }).success, false);
  assert.equal(bookmarks.safeParse({ pdf: 'a.pdf', output: 'o.pdf', outline: [{ title: 't', page: 0 }], confirm: true }).success, false);

  const attachments = byName.get('browser_pdf_attachments').inputSchema;
  assert.equal(attachments.safeParse({ pdf: 'a.pdf', output: 'o.pdf', attachments: [{ name: 'n', path: 'p' }], confirm: true }).success, true);
  assert.equal(attachments.safeParse({ pdf: 'a.pdf', output: 'o.pdf', attachments: [], confirm: true }).success, false);
  assert.equal(attachments.safeParse({ pdf: 'a.pdf', output: 'o.pdf', attachments: [{ name: 'n', path: 'p' }] }).success, false);
});

test('MAIN-01 PDF slice preserves browser_pdf render behavior through composition', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-main01-pdf-render-' });
  const pdfBytes = Buffer.from('%PDF-1.4 synthetic render fixture');
  const broker = fakeBroker((method) => {
    if (method === 'browser.pdf') return { base64: pdfBytes.toString('base64'), tab_id: 7 };
    return { method };
  }, { attachedTabId: 7 });
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({
    audit: false,
    env: { HERMES_BROWSER_INPUT_ROOT: iso.root, HERMES_BROWSER_OUTPUT_ROOT: iso.root },
  })));
  await tools.ready;

  const outputDir = path.join(iso.root, 'render');
  const rendered = await tools.get('browser_pdf').handler({ tab_id: 7, output_dir: outputDir, scale: 2, confirm: true });
  assert.equal(rendered.tab_id, 7);
  assert.ok(rendered.bytes > 0);
  assert.equal(existsSync(rendered.path), true, 'the rendered PDF is written');
  assert.equal(rendered.path.startsWith(outputDir), true);
  assert.deepEqual(await readFile(rendered.path), pdfBytes, 'the written bytes are the broker PDF data');
  const dirStat = await stat(outputDir);
  assert.equal(dirStat.mode & 0o777, 0o700, 'the output directory is created 0700');
  const call = broker.calls.find((entry) => entry.method === 'browser.pdf');
  assert.deepEqual(call.params, { tab_id: 7, output_dir: outputDir, scale: 2, confirm: true }, 'render forwards the raw args (confirm included) to the broker');

  const noData = fakeBroker(() => ({ tab_id: 7 }), { attachedTabId: 7 });
  const noDataTools = iso.trackTools(createBrowserTools(noData, iso.toolOptions({
    audit: false,
    env: { HERMES_BROWSER_INPUT_ROOT: iso.root, HERMES_BROWSER_OUTPUT_ROOT: iso.root },
  })));
  await noDataTools.ready;
  await assert.rejects(
    () => noDataTools.get('browser_pdf').handler({ tab_id: 7, output_dir: path.join(iso.root, 'render2'), confirm: true }),
    /browser\.pdf returned no PDF data\./,
  );
});

test('MAIN-01 PDF slice preserves aggregate boundaries (cumulative merge pages, outline entry cap)', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-main01-pdf-aggregate-' });
  const tools = iso.trackTools(createBrowserTools(fakeBroker(), iso.toolOptions({
    audit: false,
    env: { HERMES_BROWSER_INPUT_ROOT: iso.root, HERMES_BROWSER_OUTPUT_ROOT: iso.root },
  })));
  await tools.ready;
  const { PDFDocument } = await import('pdf-lib');
  const makePdf = async (name, pages) => {
    const doc = await PDFDocument.create();
    for (let index = 0; index < pages; index += 1) doc.addPage();
    const file = path.join(iso.root, name);
    await writeFile(file, await doc.save());
    return file;
  };

  // Cumulative merge pages: 300 + 300 = 600 exceeds the 500-page document cap
  // even though each source is individually within the limit.
  const first = await makePdf('first-300.pdf', 300);
  const second = await makePdf('second-300.pdf', 300);
  await assert.rejects(
    () => tools.get('browser_pdf_merge').handler({ files: [first, second], output: path.join(iso.root, 'merged.pdf'), confirm: true }),
    /PDF page count 600 exceeds the 500-page limit\./,
    'the cumulative merged page count is bounded, not just each source',
  );

  // Outline entry cap: 6 top-level entries x 200 children = 1206 total entries
  // exceeds the 1000-entry outline cap while remaining schema-valid
  // (500 top-level max, 200 children max) and page-valid (1-page document).
  const onePage = await makePdf('one-page.pdf', 1);
  const outline = new Array(6).fill(null).map(() => ({
    title: 'top',
    page: 1,
    children: new Array(200).fill(null).map(() => ({ title: 'child', page: 1 })),
  }));
  await assert.rejects(
    () => tools.get('browser_pdf_bookmarks').handler({
      pdf: onePage,
      output: path.join(iso.root, 'outlined.pdf'),
      outline,
      confirm: true,
    }),
    /PDF outline is limited to 1000 entries\./,
    'the aggregate outline entry count is bounded across nesting levels',
  );
});

test('MAIN-01 PDF composition preserves 107 slots, SEC-13 gates, and exact signals', async (t) => {
  const iso = registerIsolation(t, { prefix: 'hermes-main01-pdf-composition-' });
  const pdfBytes = Buffer.from('%PDF-1.4 synthetic render fixture');
  const broker = fakeBroker((method) => {
    if (method === 'browser.pdf') return { base64: pdfBytes.toString('base64'), tab_id: 1 };
    return { method };
  }, { attachedTabId: 1 });
  const tools = iso.trackTools(createBrowserTools(broker, iso.toolOptions({
    audit: false,
    env: { HERMES_BROWSER_INPUT_ROOT: iso.root, HERMES_BROWSER_OUTPUT_ROOT: iso.root },
  })));
  await tools.ready;
  assert.equal(tools.size, 107);
  assert.deepEqual([...tools.keys()], expectedTools);
  assert.deepEqual([...tools.keys()].slice(92, 97), ['browser_pdf', 'browser_pdf_merge', 'browser_pdf_split', 'browser_pdf_bookmarks', 'browser_pdf_attachments']);

  const before = broker.calls.length;
  await assert.rejects(
    tools.get('browser_pdf').handler({ tab_id: 1, output_dir: path.join(iso.root, 'gated') }),
    (error) => error?.code === 'CONFIRM_REQUIRED',
  );
  assert.equal(broker.calls.length, before, 'ungated render never reaches the broker');
  const plan = await tools.get('browser_pdf').handler({ tab_id: 1, output_dir: path.join(iso.root, 'planned'), dry_run: true });
  assert.equal(plan.dry_run, true);
  assert.equal(plan.confirm_required, true);
  assert.equal(broker.calls.length, before, 'dry-run never reaches the broker');
  assert.equal(existsSync(path.join(iso.root, 'planned')), false, 'dry-run writes no directory');

  const controller = new AbortController();
  await tools.get('browser_pdf').handler({ tab_id: 1, output_dir: path.join(iso.root, 'signaled'), confirm: true }, { signal: controller.signal });
  const call = broker.calls.find((entry) => entry.method === 'browser.pdf');
  assert.ok(call, 'confirmed render reached the synthetic broker');
  assert.equal(call.options?.signal, controller.signal, 'render receives the exact caller signal');
});
