import { z } from 'zod';
import { existsSync, readFileSync } from 'node:fs';
import {
  RUNTIME_TRACE_DEADLINES,
  evaluateInIsolatedWorld,
  withIsolatedWorld,
} from './runtime-trace.mjs';
import {
  DEFAULT_INPUT_FILE_BYTES,
  InputPathError,
  configuredInputRoots,
  resolveInputPath,
} from './path-policy.mjs';

/**
 * MAIN-01 4B slice 3b: browser_accessibility_audit + the action tools
 * (browser_click/hover/drag/fill/fill_form/upload/select/check/type/press/
 * scroll/scroll_to/wait/screenshot — registry indices 31-45), extracted
 * verbatim from the giant inline array in browser-tools.mjs. Deps passed
 * directly (all defined before the array): base, browserAction, readOnly,
 * destructiveAction, ref, formField, UPLOAD_MAX_BATCH_BYTES and checkWait
 * are module-level consts/functions; axeCorePath, fetchTabInventory,
 * resolveAttachedOperationTab, requireTargetId, resolveRemoteOrThrow,
 * openSession, settings and broker (the signal facade) are before-array
 * bindings. Policy/helper imports use the same sources browser-tools.mjs
 * used. The wait annotations inline spread ({...browserAction,
 * idempotentHint:true}) is kept verbatim. The SEC-09 attach mirror, broker
 * signal facade and outermost SEC-13 wrapper stay in browser-tools.mjs.
 */
export function createActionToolDefinitions({
  base, browserAction, readOnly, destructiveAction, ref, formField,
  UPLOAD_MAX_BATCH_BYTES, checkWait, axeCorePath, fetchTabInventory,
  resolveAttachedOperationTab, requireTargetId, resolveRemoteOrThrow,
  openSession, settings, broker,
} = {}) {
  if (!base || typeof base !== 'object') throw new TypeError('base is required.');
  if (!browserAction || typeof browserAction !== 'object') throw new TypeError('browserAction is required.');
  if (!readOnly || typeof readOnly !== 'object') throw new TypeError('readOnly is required.');
  if (!destructiveAction || typeof destructiveAction !== 'object') throw new TypeError('destructiveAction is required.');
  if (!ref || typeof ref !== 'object') throw new TypeError('ref is required.');
  if (!formField || typeof formField !== 'object') throw new TypeError('formField is required.');
  if (typeof UPLOAD_MAX_BATCH_BYTES !== 'number') throw new TypeError('UPLOAD_MAX_BATCH_BYTES is required.');
  if (typeof checkWait !== 'function') throw new TypeError('checkWait is required.');
  if (typeof axeCorePath !== 'string' || axeCorePath.length === 0) throw new TypeError('axeCorePath is required.');
  if (typeof fetchTabInventory !== 'function') throw new TypeError('fetchTabInventory is required.');
  if (typeof resolveAttachedOperationTab !== 'function') throw new TypeError('resolveAttachedOperationTab is required.');
  if (typeof requireTargetId !== 'function') throw new TypeError('requireTargetId is required.');
  if (typeof resolveRemoteOrThrow !== 'function') throw new TypeError('resolveRemoteOrThrow is required.');
  if (typeof openSession !== 'function') throw new TypeError('openSession is required.');
  if (!settings || typeof settings !== 'object') throw new TypeError('settings is required.');
  if (!broker || typeof broker !== 'object') throw new TypeError('broker is required.');
  if (typeof broker.request !== 'function') throw new TypeError('broker.request is required.');

  return [
    ['browser_accessibility_audit', {
      description: 'Runs axe-core 4.14.1 in the selected page and returns violations with rule id, impact, help and target selectors. Requires an explicitly attached tab (browser_select_tab with confirm: true). Injects axe-core into a Page-created isolated world (never the page main world, so monkey-patched page globals cannot affect results), runs a bounded rule set (rules opt-in or exclude) under a 60s deadline, and always cleans up the injection in the same isolated world. Returns no page HTML or text; use format json for the redacted nodes (max_nodes). Read-only.',
      annotations: readOnly,
      inputSchema: { ...base, rules: z.array(z.string().min(1).max(100)).max(100).optional(), exclude: z.array(z.string().min(1).max(100)).max(100).optional(), max_nodes: z.number().int().min(1).max(500).optional().default(100), format: z.enum(['summary', 'json']).optional().default('summary') },
      handler: async (args, context) => {
        const { tab_id, rules, exclude, max_nodes = 100, format = 'summary' } = args ?? {};
        if (!existsSync(axeCorePath)) throw new Error(`axe-core not found at ${axeCorePath}. Run npm install && vendor axe-core.`);
        const inventory = await fetchTabInventory();
        // SEC-09: an explicitly attached tab is required; no auto-select fallback.
        const { tab } = await resolveAttachedOperationTab('browser.accessibility_audit', { tab_id }, inventory);
        if (!tab) throw new Error('Tab not found. Call browser_tabs and choose a current tab_id.');
        // SEC-08: exact stable target id only; URL/title selection is removed.
        const targetId = requireTargetId(tab, 'browser_accessibility_audit');
        const runOptions = { resultTypes: ['violations'] };
        if (rules && rules.length > 0) runOptions.runOnly = { type: 'rule', values: rules };
        if (exclude && exclude.length > 0) runOptions.rules = Object.fromEntries(exclude.map((id) => [id, { enabled: false }]));
        const axeSource = readFileSync(axeCorePath, 'utf8');
        const remote = await resolveRemoteOrThrow(context?.signal ?? null);
        const session = await openSession({ targetId, config: remote, signal: context?.signal ?? null });
        try {
          // SEC-12: inject, run, and clean up inside ONE Page-created isolated
          // world under the ratified 60s axe deadline and caller signal. A
          // main-world monkey-patched axe cannot affect the result, and there
          // is no main-world fallback.
          const value = await withIsolatedWorld(session, async ({ contextId, remaining, deadlines, signal }) => {
            await evaluateInIsolatedWorld(session, contextId, axeSource, { awaitPromise: false, returnByValue: false, deadlineMs: remaining(), deadlines, signal });
            const expression = `(() => new Promise((resolve, reject) => { axe.run(document, ${JSON.stringify(runOptions)}).then(resolve, reject); }))()`;
            return evaluateInIsolatedWorld(session, contextId, expression, { awaitPromise: true, returnByValue: true, deadlineMs: remaining(), deadlines, signal });
          }, {
            worldName: `HermesBrowserAxe-${tab.id}-${Date.now()}`,
            cleanupExpression: 'try { if (window.axe && axe.cleanup) axe.cleanup(); delete window.axe; } catch (e) {}',
            deadlineMs: RUNTIME_TRACE_DEADLINES.axeMs,
            signal: context?.signal ?? null,
          });
          if (!value) throw new Error('axe-core returned no result.');
          const violations = (value.violations ?? []).map((rule) => ({
            id: rule.id,
            impact: rule.impact,
            help: rule.help,
            nodes: (rule.nodes ?? []).slice(0, max_nodes).map((node) => ({ target: node.target })),
          }));
          const summary = {
            violations: value.violations?.length ?? 0,
            rules: violations.map((rule) => ({ id: rule.id, impact: rule.impact })),
            passes: value.passes?.length ?? 0,
            incomplete: value.incomplete?.length ?? 0,
            inapplicable: value.inapplicable?.length ?? 0,
          };
          return {
            tab_id: tab.id,
            summary,
            violations: format === 'json' ? violations : violations.map((rule) => ({ id: rule.id, impact: rule.impact, help: rule.help, node_count: rule.nodes.length })),
          };
        } finally {
          // The isolated-world cleanup ran inside withIsolatedWorld; closing the
          // session finishes teardown exactly once.
          session.close();
        }
      },
    }],
    ['browser_click', {
      description: 'Clicks a control by its reference from the current snapshot.',
      annotations: browserAction,
      inputSchema: { ...base, ref, button: z.enum(['left', 'right', 'middle']).optional().default('left'), count: z.number().int().min(1).max(2).optional().default(1), modifiers: z.array(z.enum(['Alt', 'Control', 'Meta', 'Shift'])).max(4).optional().default([]) },
      handler: async ({ tab_id, ref, button = 'left', count = 1, modifiers = [], foreground = false }) => broker.request('browser.click', { tab_id, ref, button, count, modifiers, foreground }),
    }],
    ['browser_hover', {
      description: 'Moves the pointer over a control without clicking it.',
      annotations: browserAction,
      inputSchema: { ...base, ref },
      handler: async ({ tab_id, ref, foreground = false }) => broker.request('browser.hover', { tab_id, ref, foreground }),
    }],
    ['browser_drag', {
      description: 'Drags from one current-snapshot control reference to another.',
      annotations: browserAction,
      inputSchema: { ...base, from_ref: z.string().min(1).max(40), to_ref: z.string().min(1).max(40) },
      handler: async ({ tab_id, from_ref, to_ref, foreground = false }) => broker.request('browser.drag', { tab_id, from_ref, to_ref, foreground }),
    }],
    ['browser_fill', {
      description: 'Replaces text in a writable field. Password, one-time-code, and financial-data inputs require the user opt-in in extension options.',
      annotations: browserAction,
      inputSchema: { ...base, ref, text: z.string().max(20000), clear: z.boolean().optional().default(true) },
      handler: async ({ tab_id, ref, text, clear = true, foreground = false }) => broker.request('browser.fill', { tab_id, ref, text, clear, foreground }),
    }],
    ['browser_fill_form', {
      description: 'Fills several fields in order using text, select, or checked-state operations.',
      annotations: browserAction,
      inputSchema: { ...base, fields: z.array(formField).min(1).max(50) },
      handler: async ({ tab_id, fields, foreground = false }) => broker.request('browser.fill_form', { tab_id, fields, foreground }),
    }],
    ['browser_upload', {
      description: 'Sets files on a file input using confirmed local absolute paths under HERMES_BROWSER_INPUT_ROOT. Requires confirm:true; allows at most 20 files, 50 MiB per file, and 200 MiB per batch. Local paths are not recorded or returned.',
      annotations: destructiveAction,
      inputSchema: { ...base, ref, files: z.array(z.string().min(1).max(4000)).min(1).max(20), confirm: z.literal(true) },
      handler: async ({ tab_id, ref, files, confirm, foreground = false }) => {
        if (!Array.isArray(files) || files.length < 1 || files.length > 20) {
          throw new InputPathError('browser_upload requires between 1 and 20 files.');
        }
        const roots = configuredInputRoots({ env: settings.env });
        const resolvedFiles = [];
        const inputRoots = new Set();
        let totalBytes = 0;
        for (const file of files) {
          const resolved = await resolveInputPath(file, {
            roots,
            confirm,
            maxBytes: DEFAULT_INPUT_FILE_BYTES,
            label: 'upload file',
          });
          totalBytes += resolved.size;
          if (totalBytes > UPLOAD_MAX_BATCH_BYTES) {
            throw new InputPathError(`Upload batch exceeds the 200 MiB (${UPLOAD_MAX_BATCH_BYTES}-byte) limit.`);
          }
          resolvedFiles.push(resolved.realPath);
          inputRoots.add(resolved.root);
        }
        // SEC-09: attach check runs AFTER input/path/confirm validation and
        // BEFORE the first broker side effect, so rejected uploads still make
        // zero broker calls.
        await resolveAttachedOperationTab('browser.upload', { tab_id });
        const result = await broker.request('browser.upload', {
          tab_id,
          ref,
          files: resolvedFiles,
          input_roots: [...inputRoots],
          confirm: true,
          foreground,
        });
        if (!result || !Array.isArray(result.files) || result.files.length !== resolvedFiles.length) {
          throw new Error('browser.upload returned invalid file metadata.');
        }
        return {
          tab_id,
          ref,
          uploaded: resolvedFiles.length,
          files: result.files.map((file) => ({
            name: String(file?.name ?? '').replace(/\\/g, '/').split('/').pop().slice(0, 255),
            size: Number.isFinite(file?.size) && file.size >= 0 ? file.size : 0,
          })),
        };
      },
    }],
    ['browser_select', {
      description: 'Selects one or more options in a dropdown using their option values.',
      annotations: browserAction,
      inputSchema: { ...base, ref, values: z.array(z.string().max(500)).min(1).max(100) },
      handler: async ({ tab_id, ref, values, foreground = false }) => broker.request('browser.select', { tab_id, ref, values, foreground }),
    }],
    ['browser_check', {
      description: 'Sets a checkbox or radio control to the requested checked state.',
      annotations: browserAction,
      inputSchema: { ...base, ref, checked: z.boolean() },
      handler: async ({ tab_id, ref, checked, foreground = false }) => broker.request('browser.check', { tab_id, ref, checked, foreground }),
    }],
    ['browser_type', {
      description: 'Types text into a writable field. Sensitive inputs require the extension-options opt-in. Kept as a compatibility alias for browser_fill.',
      annotations: browserAction,
      inputSchema: { ...base, ref, text: z.string().max(20000), clear: z.boolean().optional().default(true) },
      handler: async ({ tab_id, ref, text, clear = true, foreground = false }) => broker.request('browser.type', { tab_id, ref, text, clear, foreground }),
    }],
    ['browser_press', {
      description: 'Sends a keyboard key or chord to the selected page, for example Enter, Escape, Tab, or Control+A.',
      annotations: browserAction,
      inputSchema: { ...base, key: z.string().min(1).max(32), modifiers: z.array(z.enum(['Alt', 'Control', 'Meta', 'Shift'])).max(4).optional().default([]) },
      handler: async ({ tab_id, key, modifiers = [], foreground = false }) => broker.request('browser.press', { tab_id, key, modifiers, foreground }),
    }],
    ['browser_scroll', {
      description: 'Scrolls the selected page by a bounded number of CSS pixels.',
      annotations: browserAction,
      inputSchema: { ...base, direction: z.enum(['up', 'down']), amount: z.number().int().min(100).max(10000).optional().default(800) },
      handler: async ({ tab_id, direction, amount = 800, foreground = false }) => broker.request('browser.scroll', { tab_id, direction, amount, foreground }),
    }],
    ['browser_scroll_to', {
      description: 'Scrolls a referenced control into view.',
      annotations: browserAction,
      inputSchema: { ...base, ref },
      handler: async ({ tab_id, ref, foreground = false }) => broker.request('browser.scroll_to', { tab_id, ref, foreground }),
    }],
    ['browser_wait', {
      description: 'Waits for a load, text, element, URL, or bounded delay. Returns met:false on timeout rather than treating timeout as an action success.',
      annotations: { ...browserAction, idempotentHint: true },
      inputSchema: { ...base, condition: z.enum(['load', 'text', 'textGone', 'element', 'elementGone', 'url', 'delay']).optional(), text: z.string().max(1000).optional(), selector: z.string().max(1000).optional(), ref: z.string().max(40).optional(), url: z.string().max(2000).optional(), delay_ms: z.number().int().min(0).max(30000).optional(), timeout_ms: z.number().int().min(100).max(30000).optional(), frame_id: z.string().max(128).optional() },
      handler: async (params = {}) => broker.request('browser.wait', checkWait(params)),
    }],
    ['browser_screenshot', {
      description: 'Captures a viewport, full-page, or element screenshot and returns image content. Prefer full_page false for visual checks; full_page can be slow or large on big pages. Use max_width to limit width. Set include_overlay true to keep the Hermes visual overlay visible in the capture (dev/verification mode; off by default).',
      annotations: readOnly,
      inputSchema: { ...base, ref: z.string().max(40).optional(), full_page: z.boolean().optional().default(false), format: z.enum(['png', 'jpeg', 'webp']).optional().default('png'), quality: z.number().int().min(1).max(100).optional().default(85), max_width: z.number().int().min(100).max(4000).optional(), include_overlay: z.boolean().optional() },
      handler: async ({ tab_id, ref, full_page = false, format = 'png', quality = 85, max_width, include_overlay = false }) => broker.request('browser.screenshot', { tab_id, ref, full_page, format, quality, max_width, include_overlay }, full_page ? 30000 : 15000),
    }],
  ];
}
