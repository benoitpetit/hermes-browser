import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import {
  PDF_LIMITS,
  assertPdfOutputBytes,
  assertPdfPageCount,
  writePdfOutput,
} from './pdf-policy.mjs';
import {
  configuredInputRoots,
  configuredOutputRoots,
  resolveInputPath,
  resolveOutputPath,
} from './path-policy.mjs';

/** Ordered PDF definitions composed into the 107-tool registry. */
export function createPdfToolDefinitions({ browserAction, destructiveAction, broker, settings }) {
  const resolvePdfInput = (file, confirm, label = 'PDF input') => resolveInputPath(file, {
    roots: configuredInputRoots({ env: settings.env }),
    confirm,
    maxBytes: PDF_LIMITS.maxInputBytes,
    label,
  });

  return [
    ['browser_pdf', {
      description: 'Renders an attached tab to a local PDF via Page.printToPDF and writes it to output_dir (default: a temp directory) inside the allowed output roots (current directory, temp, or HERMES_BROWSER_OUTPUT_ROOT). Returns the file path and byte count. This write always requires confirm:true and supports side-effect-free dry_run planning.',
      annotations: browserAction,
      inputSchema: z.object({
        tab_id: z.number().int().positive(),
        output_dir: z.string().min(1).max(2000).optional(),
        print_background: z.boolean().optional().default(true),
        scale: z.number().min(0.1).max(3).optional().default(1),
        page_range: z.string().max(200).optional(),
        margin_top: z.number().min(0).max(1).optional(),
        margin_bottom: z.number().min(0).max(1).optional(),
        margin_left: z.number().min(0).max(1).optional(),
        margin_right: z.number().min(0).max(1).optional(),
        paper_width: z.number().min(0.1).max(20).optional(),
        paper_height: z.number().min(0.1).max(20).optional(),
      }),
      handler: async (args) => {
        const response = await broker.request('browser.pdf', args);
        if (!response?.base64) throw new Error('browser.pdf returned no PDF data.');
        const fs = await import('node:fs/promises');
        const { randomUUID } = await import('node:crypto');
        const dir = args.output_dir ?? os.tmpdir();
        const roots = configuredOutputRoots({ env: settings.env });
        const resolved = await resolveOutputPath(dir, {
          roots,
          allowDirectory: true,
          label: 'PDF output directory',
        });
        await fs.mkdir(resolved.realPath, { recursive: true, mode: 0o700 });
        await fs.chmod(resolved.realPath, 0o700);
        const file = path.join(resolved.realPath, `hermes-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}.pdf`);
        const buffer = Buffer.from(response.base64, 'base64');
        const bytes = await writePdfOutput({ realPath: file }, buffer, { roots });
        return { path: file, bytes, tab_id: response.tab_id ?? args.tab_id };
      },
    }],

    ['browser_pdf_merge', {
      description: 'Merges confirmed local PDF inputs under HERMES_BROWSER_INPUT_ROOT into an allowed output root. Requires confirm:true; limits each input to 50 MiB, the merged document to 500 pages, and output to 100 MiB.',
      annotations: destructiveAction,
      inputSchema: z.object({
        files: z.array(z.string().min(1).max(2000)).min(1).max(50),
        output: z.string().min(1).max(2000),
        confirm: z.literal(true),
      }),
      handler: async ({ files, output, confirm }) => {
        if (!Array.isArray(files) || files.length < 1 || files.length > 50) {
          throw new Error('browser_pdf_merge requires between 1 and 50 PDF files.');
        }
        const fs = await import('node:fs/promises');
        const { PDFDocument } = await import('pdf-lib');
        const roots = configuredOutputRoots({ env: settings.env });
        const resolved = await resolveOutputPath(output, { roots, allowDirectory: false, overwrite: true, label: 'PDF output' });
        const merged = await PDFDocument.create();
        for (const file of files) {
          const input = await resolvePdfInput(file, confirm, 'PDF merge input');
          const source = await PDFDocument.load(await fs.readFile(input.realPath));
          const sourcePages = assertPdfPageCount(source.getPageCount());
          assertPdfPageCount(merged.getPageCount() + sourcePages);
          const pages = await merged.copyPages(source, source.getPageIndices());
          for (const page of pages) merged.addPage(page);
        }
        const bytes = await merged.save();
        const byteLength = await writePdfOutput(resolved, bytes, { roots });
        return { path: resolved.realPath, bytes: byteLength, pages: merged.getPageCount(), files: files.length };
      },
    }],

    ['browser_pdf_split', {
      description: 'Splits a confirmed local PDF under HERMES_BROWSER_INPUT_ROOT into page ranges in an allowed output directory. Requires confirm:true; limits input to 50 MiB and 500 pages, and aggregate output to 100 MiB.',
      annotations: destructiveAction,
      inputSchema: z.object({
        pdf: z.string().min(1).max(2000),
        ranges: z.array(z.string().min(1).max(100)).min(1).max(100),
        output_dir: z.string().min(1).max(2000).optional(),
        confirm: z.literal(true),
      }),
      handler: async ({ pdf, ranges, output_dir, confirm }) => {
        if (!Array.isArray(ranges) || ranges.length < 1 || ranges.length > 100) {
          throw new Error('browser_pdf_split requires between 1 and 100 page ranges.');
        }
        const fs = await import('node:fs/promises');
        const { PDFDocument } = await import('pdf-lib');
        const roots = configuredOutputRoots({ env: settings.env });
        const dir = output_dir ?? os.tmpdir();
        const resolved = await resolveOutputPath(dir, { roots, allowDirectory: true, label: 'PDF split output directory' });
        const input = await resolvePdfInput(pdf, confirm, 'PDF split input');
        const source = await PDFDocument.load(await fs.readFile(input.realPath));
        const total = assertPdfPageCount(source.getPageCount());
        const parsed = ranges.map((range) => {
          if (range === 'all') return { start: 1, end: total };
          const match = /^\s*(\d+)(?:\-(\d+))?\s*$/.exec(range);
          if (!match) throw new Error(`Invalid PDF page range: ${range}`);
          const start = Number(match[1]);
          const end = match[2] ? Number(match[2]) : start;
          if (start < 1 || end < start || end > total) throw new Error(`PDF page range out of bounds: ${range}`);
          return { start, end };
        });
        const outputs = [];
        let totalOutputBytes = 0;
        for (const range of parsed) {
          const out = await PDFDocument.create();
          const indices = [];
          for (let page = range.start; page <= range.end; page += 1) indices.push(page - 1);
          const pages = await out.copyPages(source, indices);
          for (const page of pages) out.addPage(page);
          const name = `hermes-split-${range.start}-${range.end}.pdf`;
          const bytes = await out.save();
          totalOutputBytes += bytes.byteLength;
          assertPdfOutputBytes(totalOutputBytes);
          outputs.push({ name, bytes, pages: range.end - range.start + 1 });
        }
        await fs.mkdir(resolved.realPath, { recursive: true, mode: 0o700 });
        await fs.chmod(resolved.realPath, 0o700);
        const files = [];
        for (const output of outputs) {
          const outputPath = path.join(resolved.realPath, output.name);
          const bytes = await writePdfOutput({ realPath: outputPath }, output.bytes, { roots });
          files.push({ path: outputPath, bytes, pages: output.pages });
        }
        return { directory: resolved.realPath, files, pages: total, ranges: parsed.length };
      },
    }],

    ['browser_pdf_bookmarks', {
      description: 'Adds or replaces the outline of a confirmed local PDF under HERMES_BROWSER_INPUT_ROOT. Requires confirm:true; limits input to 50 MiB and 500 pages, output to 100 MiB, and the nested outline to 1000 entries.',
      annotations: destructiveAction,
      inputSchema: z.object({
        pdf: z.string().min(1).max(2000),
        output: z.string().min(1).max(2000),
        confirm: z.literal(true),
        outline: z.array(z.object({
          title: z.string().min(1).max(200),
          page: z.number().int().min(1),
          children: z.array(z.object({
            title: z.string().min(1).max(200),
            page: z.number().int().min(1),
            children: z.array(z.object({ title: z.string().min(1).max(200), page: z.number().int().min(1) })).max(200).optional(),
          })).max(200).optional(),
        })).min(1).max(500),
      }),
      handler: async ({ pdf, output, outline, confirm }) => {
        const fs = await import('node:fs/promises');
        const { PDFDocument, PDFName, PDFString, PDFArray, PDFNumber } = await import('pdf-lib');
        const roots = configuredOutputRoots({ env: settings.env });
        const resolved = await resolveOutputPath(output, { roots, allowDirectory: false, overwrite: true, label: 'PDF output' });
        const input = await resolvePdfInput(pdf, confirm, 'PDF bookmark input');
        const source = await PDFDocument.load(await fs.readFile(input.realPath));
        const pageCount = assertPdfPageCount(source.getPageCount());
        const pageRefs = source.getPages().map((page) => page.ref);
        const checkPages = (entries) => {
          for (const entry of entries) {
            if (entry.page > pageCount) throw new Error(`PDF outline page ${entry.page} is outside the document (${pageCount} pages).`);
            if (Array.isArray(entry.children)) checkPages(entry.children);
          }
        };
        checkPages(outline);
        const context = source.context;
        const stats = { total: 0 };
        const buildLevel = (entries, parentRef) => {
          const nodes = entries.map((entry) => {
            stats.total += 1;
            const dict = context.obj({});
            dict.set(PDFName.of('Title'), PDFString.of(entry.title));
            const dest = PDFArray.withContext(context);
            dest.push(pageRefs[entry.page - 1]);
            dest.push(PDFName.of('Fit'));
            dict.set(PDFName.of('Dest'), dest);
            return { ref: context.register(dict), dict, entry };
          });
          nodes.forEach((node, index) => {
            node.dict.set(PDFName.of('Parent'), parentRef);
            if (index > 0) node.dict.set(PDFName.of('Prev'), nodes[index - 1].ref);
            if (index < nodes.length - 1) node.dict.set(PDFName.of('Next'), nodes[index + 1].ref);
            const children = Array.isArray(node.entry.children) ? node.entry.children : [];
            if (children.length) {
              const before = stats.total;
              const childNodes = buildLevel(children, node.ref);
              node.dict.set(PDFName.of('First'), childNodes[0].ref);
              node.dict.set(PDFName.of('Last'), childNodes[childNodes.length - 1].ref);
              node.dict.set(PDFName.of('Count'), PDFNumber.of(stats.total - before));
            }
          });
          return nodes;
        };
        const outlines = context.obj({});
        outlines.set(PDFName.of('Type'), PDFName.of('Outlines'));
        const outlinesRef = context.register(outlines);
        const top = buildLevel(outline, outlinesRef);
        if (stats.total > 1000) throw new Error('PDF outline is limited to 1000 entries.');
        outlines.set(PDFName.of('First'), top[0].ref);
        outlines.set(PDFName.of('Last'), top[top.length - 1].ref);
        outlines.set(PDFName.of('Count'), PDFNumber.of(stats.total));
        source.catalog.set(PDFName.of('Outlines'), outlinesRef);
        const bytes = await source.save();
        const byteLength = await writePdfOutput(resolved, bytes, { roots });
        return { path: resolved.realPath, bytes: byteLength, pages: pageCount, outline: stats.total };
      },
    }],

    ['browser_pdf_attachments', {
      description: 'Embeds confirmed local attachments into a confirmed local PDF under HERMES_BROWSER_INPUT_ROOT. Requires confirm:true; limits each input to 50 MiB, the document to 500 pages, attachments to 100 files and 100 MiB aggregate, and output to 100 MiB.',
      annotations: destructiveAction,
      inputSchema: z.object({
        pdf: z.string().min(1).max(2000),
        output: z.string().min(1).max(2000),
        confirm: z.literal(true),
        attachments: z.array(z.object({
          name: z.string().min(1).max(200),
          path: z.string().min(1).max(2000),
          mime_type: z.string().min(1).max(200).optional(),
        })).min(1).max(100),
      }),
      handler: async ({ pdf, output, attachments, confirm }) => {
        if (!Array.isArray(attachments) || attachments.length < 1 || attachments.length > PDF_LIMITS.maxAttachments) {
          throw new Error(`browser_pdf_attachments requires between 1 and ${PDF_LIMITS.maxAttachments} attachments.`);
        }
        const fs = await import('node:fs/promises');
        const { PDFDocument } = await import('pdf-lib');
        const roots = configuredOutputRoots({ env: settings.env });
        const resolved = await resolveOutputPath(output, { roots, allowDirectory: false, overwrite: true, label: 'PDF output' });
        const input = await resolvePdfInput(pdf, confirm, 'PDF attachment source');
        const resolvedAttachments = [];
        let attachmentBytes = 0;
        for (const attachment of attachments) {
          const attachmentInput = await resolvePdfInput(attachment.path, confirm, 'PDF attachment');
          attachmentBytes += attachmentInput.size;
          if (attachmentBytes > PDF_LIMITS.maxOutputBytes) {
            throw new Error(`PDF attachment batch exceeds the ${PDF_LIMITS.maxOutputBytes}-byte aggregate limit.`);
          }
          resolvedAttachments.push({ attachment, input: attachmentInput });
        }
        const source = await PDFDocument.load(await fs.readFile(input.realPath));
        const pageCount = assertPdfPageCount(source.getPageCount());
        for (const { attachment, input: attachmentInput } of resolvedAttachments) {
          const data = await fs.readFile(attachmentInput.realPath);
          await source.attach(data, attachment.name, attachment.mime_type ?? 'application/octet-stream');
        }
        const bytes = await source.save();
        const byteLength = await writePdfOutput(resolved, bytes, { roots });
        return { path: resolved.realPath, bytes: byteLength, pages: pageCount, attachments: attachments.length };
      },
    }],
  ];
}
