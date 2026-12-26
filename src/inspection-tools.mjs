import { z } from 'zod';
import { existsSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { throwIfAborted } from './download-policy.mjs';
import { configuredOutputRoots, resolveOutputPath, writeOutputFile } from './path-policy.mjs';
import {
  VisualDiffPolicyError,
  decodePngBase64,
  inspectPngBytes,
  readBoundedFile,
  readPngHeader,
} from './visual-diff-policy.mjs';
import { comparePngFiles } from './visual-diff.mjs';
import { captureCase } from './capture-case.mjs';

/**
 * MAIN-01 4B slice 3c: browser_visual_diff, browser_dialog, browser_requests,
 * browser_network_list, browser_network_get, browser_clear_requests,
 * browser_console, browser_capture_case (registry indices 46-53), extracted
 * verbatim from the giant inline array in browser-tools.mjs. Deps passed
 * directly (all defined before the array): base, browserAction, readOnly and
 * tabId are module-level consts; settings, broker (the signal facade),
 * resolveAttachedOperationTab and artifactRegistry are before-array bindings.
 * Policy/helper imports use the same sources browser-tools.mjs used.
 * Annotations that are inline objects in the source (visual_diff,
 * clear_requests, capture_case) are kept verbatim. The SEC-09 preflight,
 * broker signal facade and outermost SEC-13 wrapper stay in
 * browser-tools.mjs and keep wrapping the composed definitions.
 */
export function createInspectionToolDefinitions({ base, browserAction, readOnly, tabId, settings, broker, resolveAttachedOperationTab, artifactRegistry } = {}) {
  if (!base || typeof base !== 'object') throw new TypeError('base is required.');
  if (!browserAction || typeof browserAction !== 'object') throw new TypeError('browserAction is required.');
  if (!readOnly || typeof readOnly !== 'object') throw new TypeError('readOnly is required.');
  if (!tabId || typeof tabId !== 'object') throw new TypeError('tabId is required.');
  if (!settings || typeof settings !== 'object') throw new TypeError('settings is required.');
  if (!broker || typeof broker !== 'object') throw new TypeError('broker is required.');
  if (typeof broker.request !== 'function') throw new TypeError('broker.request is required.');
  if (typeof resolveAttachedOperationTab !== 'function') throw new TypeError('resolveAttachedOperationTab is required.');
  if (!artifactRegistry || typeof artifactRegistry !== 'object') throw new TypeError('artifactRegistry is required.');

  return [
    ['browser_visual_diff', {
      description: 'Compares a saved baseline PNG with the current page (viewport/full-page/element via ref) or another PNG. Bounded color tolerance and changed-pixel ratio, optional annotated diff PNG, 0600 outputs and temp capture cleanup. Existing-baseline comparison without annotations is read-only and ungated. Creating/updating a baseline or writing annotations requires confirm:true and supports dry_run.',
      annotations: { ...browserAction, idempotentHint: true },
      inputSchema: { ...base, baseline_path: z.string().min(1).max(1000), current_path: z.string().min(1).max(1000).optional(), full_page: z.boolean().optional().default(false), ref: z.string().max(40).optional(), tolerance: z.number().min(0).max(1).optional().default(0.01), update_baseline: z.boolean().optional().default(false), annotations: z.boolean().optional().default(false), annotation_path: z.string().min(1).max(1000).optional(), confirm: z.boolean().optional().default(false), format: z.enum(['summary', 'json']).optional().default('summary') },
      handler: async (args, context) => {
        const signal = context?.signal ?? null;
        throwIfAborted(signal);
        const fs = await import('node:fs/promises');
        const roots = configuredOutputRoots({ env: settings.env });
        const baseline = await resolveOutputPath(args.baseline_path, { roots, allowDirectory: false, overwrite: true, label: 'visual baseline' });
        const annotation = args.annotation_path ? await resolveOutputPath(args.annotation_path, { roots, allowDirectory: false, overwrite: true, label: 'visual annotation' }) : null;
        const baselineExists = existsSync(baseline.realPath);
        const writesBaseline = args.update_baseline === true || !baselineExists;
        if ((writesBaseline || args.annotations === true) && args.confirm !== true) {
          throw new Error('browser_visual_diff requires confirm:true before creating/updating a baseline or writing annotations.');
        }
        let currentPath = args.current_path
          ? (await resolveOutputPath(args.current_path, { roots, allowDirectory: false, overwrite: true, label: 'visual current' })).realPath
          : null;
        const tempDir = currentPath ? null : await fs.mkdtemp(path.join(os.tmpdir(), 'hermes-visual-'));
        currentPath ??= path.join(tempDir, 'current.png');
        try {
          if (tempDir) await fs.chmod(tempDir, 0o700);
          // Preflight existing inputs before any browser side effect or decode.
          if (baselineExists) await readPngHeader(baseline.realPath);
          let currentHeader = args.current_path ? await readPngHeader(currentPath) : null;
          if (!args.current_path) {
            // SEC-09: attach check after path/confirm validation, before the
            // first broker side effect.
            await resolveAttachedOperationTab('browser.screenshot', { tab_id: args.tab_id });
            const shot = await broker.request('browser.screenshot', { tab_id: args.tab_id, ref: args.ref, full_page: args.full_page, format: 'png', quality: 100 }, 30000);
            if (!shot?.data) throw new Error('browser.screenshot returned no image data.');
            if (shot.mimeType && shot.mimeType !== 'image/png') {
              throw new VisualDiffPolicyError('VISUAL_IMAGE_INVALID', `Screenshot MIME mismatch: ${shot.mimeType}.`);
            }
            const decoded = Buffer.isBuffer(shot.data)
              ? { ...inspectPngBytes(shot.data), bytes: shot.data }
              : decodePngBase64(String(shot.data));
            currentHeader = decoded;
            await writeOutputFile(currentPath, decoded.bytes, { roots, label: 'visual current' });
          }
          if (writesBaseline) {
            const bytes = await readBoundedFile(currentPath);
            await writeOutputFile(baseline.realPath, bytes, { roots, label: 'visual baseline' });
            return {
              status: 'new-baseline',
              baseline_path: baseline.realPath,
              dimensions: { width: currentHeader.width, height: currentHeader.height },
              summary: { baseline_created: true, tolerance: args.tolerance },
            };
          }
          const comparison = await comparePngFiles({
            baselinePath: baseline.realPath,
            currentPath,
            annotations: args.annotations === true,
            signal,
          });
          if (comparison.dimensionsChanged) {
            return { status: 'dimensions-changed', baseline: comparison.baseline, current: comparison.current, baseline_path: baseline.realPath, current_path: args.current_path ?? null };
          }
          const ratio = comparison.ratio;
          const changed = comparison.changed;
          let annotationPath = null;
          if (args.annotations) {
            const out = annotation?.realPath ?? `${baseline.realPath}.diff.png`;
            await writeOutputFile(out, comparison.annotation, { roots, label: 'visual annotation' });
            annotationPath = out;
          }
          const status = ratio <= args.tolerance ? 'identical' : 'different';
          const severity = changed === 0 ? 'none' : ratio <= 0.01 ? 'minor' : 'major';
          const result = {
            status,
            severity,
            tolerance: args.tolerance,
            changed_pixels: changed,
            changed_ratio: Number(ratio.toFixed(6)),
            dimensions: { width: comparison.width, height: comparison.height },
            baseline_path: baseline.realPath,
            current_path: args.current_path ?? null,
            annotation_path: annotationPath,
          };
          if (args.format === 'json') return result;
          return { status: result.status, severity: result.severity, tolerance: result.tolerance, changed_pixels: result.changed_pixels, changed_ratio: result.changed_ratio, dimensions: result.dimensions, baseline_path: result.baseline_path, annotation_path: annotationPath };
        } finally {
          if (tempDir) await fs.rm(tempDir, { recursive: true, force: true });
        }
      },
    }],
    ['browser_dialog', {
      description: 'Inspects or accepts/dismisses a JavaScript alert, confirm, or prompt dialog.',
      annotations: browserAction,
      inputSchema: { ...base, action: z.enum(['get', 'accept', 'dismiss']), prompt_text: z.string().max(2000).optional() },
      handler: async ({ tab_id, action, prompt_text }) => broker.request('browser.dialog', { tab_id, action, prompt_text }),
    }],
    ['browser_requests', {
      description: 'Compatibility alias returning recent bounded network request metadata. Request and response bodies are not included.',
      annotations: readOnly,
      inputSchema: { ...base, limit: z.number().int().min(1).max(500).optional().default(50) },
      handler: async ({ tab_id, limit = 50 } = {}) => broker.request('browser.requests', { tab_id, limit: Math.min(500, Math.max(1, Number(limit) || 50)) }),
    }],
    ['browser_network_list', {
      description: 'Lists recent captured request metadata with optional URL and resource-type filters.',
      annotations: readOnly,
      inputSchema: { ...base, url_contains: z.string().max(1000).optional(), resource_type: z.string().max(40).optional(), limit: z.number().int().min(1).max(500).optional().default(50) },
      handler: async ({ tab_id, url_contains, resource_type, limit = 50 } = {}) => broker.request('browser.network.list', { tab_id, url_contains, resource_type, limit }),
    }],
    ['browser_network_get', {
      description: 'Inspects one retained network request. Bodies are opt-in, truncated, and never fetched again from the website.',
      annotations: readOnly,
      inputSchema: { ...base, request_id: z.string().min(1).max(120), include_body: z.boolean().optional().default(false), include_request_body: z.boolean().optional().default(false), max_body_chars: z.number().int().min(100).max(20000).optional().default(20000) },
      handler: async ({ tab_id, request_id, include_body = false, include_request_body = false, max_body_chars = 20000 }) => broker.request('browser.network.get', { tab_id, request_id, include_body, include_request_body, max_body_chars }),
    }],
    ['browser_clear_requests', {
      description: 'Clears the in-memory network metadata history for a tab.',
      annotations: { ...browserAction, destructiveHint: true },
      inputSchema: { ...base },
      handler: async ({ tab_id } = {}) => broker.request('browser.clear_requests', { tab_id }),
    }],
    ['browser_console', {
      description: 'Reads bounded console messages and uncaught errors from the selected tab.',
      annotations: readOnly,
      inputSchema: { ...base, level: z.enum(['debug', 'info', 'warn', 'error']).optional().default('debug'), limit: z.number().int().min(1).max(500).optional().default(100) },
      handler: async ({ tab_id, level = 'debug', limit = 100 } = {}) => broker.request('browser.console', { tab_id, level, limit }),
    }],
    ['browser_capture_case', {
      description: 'Captures a bounded, point-in-time evidence bundle (network, console, DOM, frames, scripts, screenshots) into a new directory. Metadata is redacted; bodies and source maps are opt-in. Page-side re-fetch is disabled unless allow_refetch is explicitly true and may expose credentials or trigger network side effects. Does not overwrite an existing directory.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema: z.object({
        tab_id: tabId,
        output_dir: z.string().min(1).max(4000).optional(),
        include_network: z.boolean().optional().default(true),
        include_console: z.boolean().optional().default(true),
        include_dom: z.boolean().optional().default(true),
        include_frames: z.boolean().optional().default(true),
        include_scripts: z.boolean().optional().default(true),
        include_screenshots: z.boolean().optional().default(true),
        include_bodies: z.boolean().optional().default(false),
        include_request_body: z.boolean().optional().default(false),
        include_response_body: z.boolean().optional().default(false),
        include_source_maps: z.boolean().optional().default(false),
        allow_refetch: z.boolean().optional().default(false),
        max_source_maps: z.number().int().min(0).max(100).optional().default(20),
        max_source_map_chars: z.number().int().min(1000).max(1000000).optional().default(200000),
        network_limit: z.number().int().min(1).max(500).optional().default(200),
        console_limit: z.number().int().min(1).max(500).optional().default(200),
        max_body_chars: z.number().int().min(100).max(20000).optional().default(20000),
        max_bodies: z.number().int().min(0).max(100).optional().default(20),
        max_dom_chars: z.number().int().min(1000).max(100000).optional().default(30000),
      }),
      handler: async (args = {}, context) => {
        const roots = configuredOutputRoots({ env: settings.env });
        const outputDir = args.output_dir
          ? (await resolveOutputPath(args.output_dir, {
            roots,
            allowDirectory: false,
            label: 'Capture output directory',
          })).realPath
          : undefined;
        // SEC-09 note: capture-case.mjs resolves its target tab internally
        // (module owned by another worker) and the extension enforces the
        // attach matrix on every internal bridge call authoritatively. No
        // server entry preflight is added here because an empty capture must
        // keep its zero-broker-call contract; the internal tab resolution is
        // reported as a remaining SEC-09 call site for the capture owner.
        return captureCase({
          broker,
          tabId: args.tab_id,
          outputDir,
          roots,
          signal: context?.signal ?? null,
          // USER-RATIFIED prudent artifact registry: the one per-store registry
          // registers the committed capture (post-rename inventory) and gates a
          // registration/capacity preflight before any temp/file side effect.
          artifactRegistry,
          options: {
            includes: {
              network: args.include_network,
              console: args.include_console,
              dom: args.include_dom,
              frames: args.include_frames,
              scripts: args.include_scripts,
              screenshots: args.include_screenshots,
            },
            includeBodies: args.include_bodies,
            includeRequestBody: args.include_request_body,
            includeResponseBody: args.include_response_body,
            includeSourceMaps: args.include_source_maps,
            allow_refetch: args.allow_refetch,
            maxSourceMaps: args.max_source_maps,
            maxSourceMapChars: args.max_source_map_chars,
            maxBodyChars: args.max_body_chars,
            maxBodies: args.max_bodies,
            networkLimit: args.network_limit,
            consoleLimit: args.console_limit,
            maxDomChars: args.max_dom_chars,
          },
        });
      },
    }],
  ];
}
