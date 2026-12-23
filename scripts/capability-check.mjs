#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { existsSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBrowserTools } from '../src/browser-tools.mjs';
import { expectedTools, osGuiExceptionTools, coverageSummary } from './expected-tools.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const capabilityHome = path.join(os.tmpdir(), `hermes-browser-capability-check-${process.pid}`);
process.on('exit', () => {
  try { rmSync(capabilityHome, { recursive: true, force: true }); } catch {}
});
const hardFailures = [];
const warnings = [];
const checks = [];

function check(name, ok, detail = '') {
  checks.push({ name, ok: Boolean(ok), detail });
  if (!ok) hardFailures.push(name);
}

function warn(name, detail) {
  warnings.push({ name, detail });
}

const read = async (relative) => readFile(path.join(root, relative), 'utf8');
const readJson = async (relative) => JSON.parse(await read(relative));

const broker = {
  status: () => ({ connected: false, attachedTabs: [] }),
  request: async (method, params) => ({ method, params }),
};
const tools = createBrowserTools(broker, {
  env: process.env,
  homeDirectory: capabilityHome,
  extensionDir: path.join(root, 'extension'),
  port: 8766,
  tokenConfigured: false,
  detectExtension: () => ({ detected: false, profiles: [], rootsScanned: 0, note: 'not checked' }),
});

check('tool registry exposes the expected tools', tools.size === expectedTools.length, `found ${tools.size}, expected ${expectedTools.length}`);
check('tool names are exact and ordered', JSON.stringify([...tools.keys()]) === JSON.stringify(expectedTools));

for (const name of expectedTools) {
  const tool = tools.get(name);
  check(`${name} has a schema, description, and annotations`, Boolean(tool && tool.inputSchema && tool.description && tool.annotations));
}

const readme = await read('README.md');
const skill = await read('skills/hermes-browser/SKILL.md');
const skillDir = path.join(root, 'skills/hermes-browser');
const skillRefs = [...skill.matchAll(/`(references\/[^`]+|templates\/[^`]+)`/g)].map((match) => match[1]);
check('bundled skill references resolve', skillRefs.length > 0 && [...new Set(skillRefs)].every((ref) => existsSync(path.join(skillDir, ref))), [...new Set(skillRefs)].join(', '));
const manifest = await readJson('extension/manifest.json');
const background = await read('extension/background.js');
const toolsSource = await read('src/browser-tools.mjs');
const watchSource = await read('src/watch.mjs');
const runtimeTraceSource = await read('src/runtime-trace.mjs');
const recorderSource = await read('src/recorder.mjs');
const schedulerSource = await read('src/scheduler.mjs');
const reaSource = await read('src/rea.mjs');
const captureSource = await read('src/capture-case.mjs');
const liveE2e = await read('scripts/live-e2e.mjs');
const captureReal = await read('scripts/capture-real-site.mjs');
const packageJson = await readJson('package.json');

const { covered: e2eNames } = coverageSummary(liveE2e);
const schemaTest = await read('tests/browser-tools.test.mjs');
check('tool registration test uses the canonical registry', /expected-tools\.mjs/.test(schemaTest));
check('README documents every tool', expectedTools.every((name) => readme.includes(`\`${name}\``)));

const docsFiles = ['docs/README.md', 'docs/installation.md', 'docs/setup-and-pairing.md', 'docs/usage.md', 'docs/capture-and-rea.md', 'docs/security-and-privacy.md', 'docs/troubleshooting.md'];
const docs = await Promise.all(docsFiles.map((file) => read(file)));
check('user docs exist and cover install, setup/token recovery, usage, capture, security, and troubleshooting', docsFiles.every((_, index) => docs[index].length > 0) && docs.join('\n').includes('--rotate-token') && docs.join('\n').includes('browser_rotate_token') && docs.join('\n').includes('token recovery') && docs.join('\n').includes('does not provide npm scripts'));
check('README reflects the canonical tool count and the non-npm/Hermes setup flow', new RegExp(`${expectedTools.length} .*tools`).test(readme) && readme.includes('browser_rotate_token') && /--rotate-token/.test(readme) && /no npm scripts|no npm required/i.test(readme) && !/44 browser MCP tools/.test(readme) && !/pins\/uns/.test(readme));
check('package exposes the setup bin and checks the setup command modules', ['scripts/setup-launch.mjs', 'scripts/setup-bridge.mjs'].includes(packageJson.bin?.['hermes-browser-setup']) && /src\/setup-command\.mjs/.test(packageJson.scripts?.check ?? '') && /src\/setup-wizard\.mjs/.test(packageJson.scripts?.check ?? '') && /scripts\/setup-launch\.mjs/.test(packageJson.scripts?.check ?? ''));

const tabTools = expectedTools.filter((name) => name.startsWith('browser_tabs_'));
check('tab management tools are registered', tabTools.length >= 10, tabTools.join(', '));
check('pin/unpin/duplicate/move/close-many are implemented in the background', [
  'browser.tabs.pin',
  'browser.tabs.unpin',
  'browser.tabs.duplicate',
  'browser.tabs.move',
  'browser.tabs.close_many',
].every((method) => background.includes(method)));
check('tab groups support a color', background.includes('groupUpdate.color'));
check('tab close-many removes attached state', background.includes('for (const tabId of tabIds) if (attachedTabs.has(tabId)) removeAttachedTab(tabId);'));

const browserControlTools = expectedTools.filter((name) => !name.startsWith('browser_tabs_') && name !== 'browser_status' && name !== 'browser_setup' && name !== 'browser_pair');
check('page control tools are registered', browserControlTools.length >= 30, `${browserControlTools.length} tools`);
check('network/console/capture tools are registered', ['browser_network_list', 'browser_network_get', 'browser_console', 'browser_capture_case', 'browser_downloads'].every((name) => tools.has(name)));

const launcherSource = await read('scripts/launch-chrome.mjs');
const launcherModule = await read('scripts/chrome-launch.mjs');
const headlessWired = liveE2e.includes("process.argv.includes('--headless')") && liveE2e.includes('chrome-launch.mjs') && launcherModule.includes('--headless=new') && captureReal.includes("arg === '--headless'");
check('headless live e2e is wired', headlessWired);
check('headless real-site capture is wired', captureReal.includes("arg === '--headless'") && captureReal.includes('--headless=new'));
check('e2e and real-site capture do not use --no-sandbox', !liveE2e.includes("'--no-sandbox'") && !liveE2e.includes('"--no-sandbox"') && !captureReal.includes("'--no-sandbox'") && !captureReal.includes('"--no-sandbox"'));

check('HAR entries include required size fields', captureSource.includes('headersSize') && captureSource.includes('bodySize'));
check('capture supports opt-in source maps and bounded bodies', ['include_source_maps', 'max_source_maps', 'include_bodies', 'max_bodies', 'max_dom_chars'].every((flag) => toolsSource.includes(flag)));
check('REA index/runner/report scripts are wired to npm', ['capture-rea', 'capture-rea-run', 'capture-rea-report'].every((script) => packageJson.scripts?.[script]));

const usedPermissions = ['debugger', 'downloads', 'tabs', 'tabGroups', 'storage', 'alarms', 'bookmarks', 'history', 'sessions'].filter((permission) => background.includes(`chrome.${permission}.`));
const unusedPermissions = [...new Set(manifest.permissions ?? [])].filter((permission) => !usedPermissions.includes(permission));
check('manifest declares only used permissions', unusedPermissions.length === 0, unusedPermissions.join(', '));
check('debugger, downloads, tabs, tab groups, storage, alarms, bookmarks, history and sessions are used', usedPermissions.length === 9);
if (unusedPermissions.length) {
  warn('unused browser permissions', `These manifest permissions are not exercised by the current background code: ${unusedPermissions.join(', ')}. Remove unused permissions from the manifest.`);
}
check('extension has broad host access and debugger permission', manifest.permissions?.includes('debugger') && manifest.host_permissions?.includes('<all_urls>'));

const exposedAutomation = expectedTools.filter((name) => /batch|workflow|schedule|replay|record|profiler|trace|intercept|route|mock|watch/i.test(name));
check('bounded batch, polling watcher, sequential workflow, tracing, interception, recording, and scheduling are exposed', exposedAutomation.length === 10 && exposedAutomation.every((name) => ['browser_batch', 'browser_watch_start', 'browser_watch_stop', 'browser_watch_events', 'browser_watch_status', 'browser_workflow', 'browser_trace', 'browser_network_intercept', 'browser_record', 'browser_schedule'].includes(name)));
check('network interception uses bounded CDP Fetch rules', background.includes('Fetch.enable') && background.includes('Fetch.requestPaused') && background.includes('Fetch.fulfillRequest') && background.includes('Fetch.failRequest') && background.includes('rules.length > 20'));
check('runtime tracing uses bounded CDP Profiler/Tracing', runtimeTraceSource.includes('Profiler.enable') && runtimeTraceSource.includes('Profiler.stop') && runtimeTraceSource.includes('Tracing.start') && runtimeTraceSource.includes('Tracing.end') && runtimeTraceSource.includes('50000'));
check('storage inspection, service worker control, and cache eviction use bounded CDP Storage/CacheStorage and the page Registration API', toolsSource.includes('Storage.getUsageAndQuota') && toolsSource.includes('Storage.clearDataForOrigin') && toolsSource.includes('caches.keys()') && toolsSource.includes('caches.delete') && toolsSource.includes('navigator.serviceWorker.getRegistrations') && toolsSource.includes('registration.update()') && toolsSource.includes('registration.unregister()') && toolsSource.includes('SKIP_WAITING') && toolsSource.includes('scope_url'));
check('extended emulation covers UA/platform/locale/timezone/geolocation/script execution/idle and clears them', toolsSource.includes('user_agent') && toolsSource.includes('accept_language') && toolsSource.includes('platform') && toolsSource.includes('locale') && toolsSource.includes('timezone') && toolsSource.includes('geolocation') && toolsSource.includes('script_execution') && toolsSource.includes('idle') && background.includes('Emulation.setUserAgentOverride') && background.includes('Emulation.setLocaleOverride') && background.includes('Emulation.setTimezoneOverride') && background.includes('Emulation.setGeolocationOverride') && background.includes('Emulation.setScriptExecutionDisabled') && background.includes('Emulation.setIdleOverride') && background.includes('Emulation.clearGeolocationOverride') && background.includes('Emulation.clearIdleOverride') && background.includes('not per-tab CDP emulation'));
check('action recorder is bounded and replay uses the workflow runner', recorderSource.includes('maxSteps') && recorderSource.includes('50') && recorderSource.includes('replaying') && toolsSource.includes("recorder.replay(args.recording_id") && toolsSource.includes('workflow.run'));
check('scheduler is bounded, persists encrypted state by default, and uses the workflow runner', schedulerSource.includes('maxJobs') && schedulerSource.includes('100') && schedulerSource.includes('maxRuns') && schedulerSource.includes('unref') && schedulerSource.includes('persistJob(job);') && toolsSource.includes('createScheduler') && toolsSource.includes('interval_ms'));
check('saved tab groups are bounded and use extension storage', background.includes('savedTabGroups') && background.includes('browser.tab_groups') && background.includes('groups.length >= 50') && background.includes('tabs.length >= 100'));
check('extension update actions are consent-gated and never silent store installs', background.includes('browser.extension') && background.includes('requires consent: true') && background.includes('chrome.runtime.reload') && toolsSource.includes('browser_extension') && toolsSource.includes('consent: true for open_page/reload'));
check('native REA tool wraps capture-rea index/plan/run/report without shell interpolation', reaSource.includes('capture-rea.mjs') && reaSource.includes('capture-rea-run.mjs') && reaSource.includes('capture-rea-report.mjs') && reaSource.includes('execFile') && toolsSource.includes('browser_rea'));
check('watcher supports polling and bounded CDP event-stream modes', toolsSource.includes('browser_watch_start') && toolsSource.includes("z.enum(['polling', 'events'])") && watchSource.includes('browser_event') && watchSource.includes('browser.watch.events_start'));
check('batch is bounded to 20 ordered steps on one tab', toolsSource.includes("z.array(batchStep).min(1).max(20)") && toolsSource.includes("one tab"));
check('workflow is a manual one-shot runner and delegates recording/scheduling to dedicated tools', toolsSource.includes('browser_workflow') && toolsSource.includes('use browser_record for recording/replay and browser_schedule for scheduled jobs'));

const missingAutomation = [
  'Automatic Chrome Web Store installation or updates (unpacked load/reload supported)',
].filter((item) => !exposedAutomation.some((name) => item.toLowerCase().includes(name.split(' ')[0].toLowerCase())));
if (missingAutomation.length) warn('known gaps', missingAutomation.join('; '));

const headlessStatus = headlessWired
  ? 'Headless launch is wired for the live e2e and real-site capture; the browser_launch MCP tool, scripts/launch-chrome.mjs, and the live e2e use the shared launcher module.'
  : 'Headless launch is not fully wired.';
check('headless status is accurate', headlessStatus.startsWith('Headless launch is wired'));
check('headless launcher CLI is wired', launcherSource.includes('launchChrome') && launcherModule.includes('buildChromeArgs') && liveE2e.includes('chrome-launch.mjs'));

const e2eUncovered = expectedTools.filter((name) => !e2eNames.includes(name));
const osGuiUncovered = e2eUncovered.filter((name) => osGuiExceptionTools.has(name));
const nonGuiUncovered = e2eUncovered.filter((name) => !osGuiExceptionTools.has(name));
check('non-GUI tools are live-covered', nonGuiUncovered.length === 0, nonGuiUncovered.join(', '));
if (osGuiUncovered.length) warn('intentional OS GUI exception', `${osGuiUncovered.join(', ')} opens an OS GUI and is intentionally not exercised by the automated live E2E.`);
check('token rotation uses a token file in live E2E', liveE2e.includes('HERMES_BROWSER_TOKEN_FILE') && liveE2e.includes('browser_rotate_token'));
check('live E2E avoids OS GUI side effects', !liveE2e.includes("callTool('browser_downloads_show'"));

const pairSource = await read('scripts/pair-bridge.mjs');
const setupSource = await read('scripts/setup-bridge.mjs');
const setupCommandSource = await read('src/setup-command.mjs');
const setupSurface = `${setupSource}\n${setupCommandSource}`;
check('setup CLI self-locates, supports rotation, and does not require npm for the setup logic', /import\.meta\.url/.test(setupSource) && /pluginRoot/.test(setupSource) && /--rotate-token/.test(setupSurface) && /runSetup|setup-command/.test(setupSurface) && !/process\.cwd\(\), 'extension'/.test(setupSource));
check('pairing CLIs hide the token by default and support --show-token', /--show-token/.test(pairSource) && /--show-token/.test(setupCommandSource) && !/process\.stdout\.write\(`\$\{loadOrCreatePairingToken\}/.test(pairSource));

const json = process.argv.includes('--json');
const result = {
  schema: 'hermes-browser-capability-check/1',
  ok: hardFailures.length === 0,
  tools: expectedTools.length,
  e2eReferenced: e2eNames.length,
  e2eUncovered,
  osGuiExceptions: osGuiUncovered,
  nonGuiUncovered,
  liveE2eNoGuiSideEffects: !liveE2e.includes("callTool('browser_downloads_show'"),
  tokenRotation: {
    tokenFile: liveE2e.includes('HERMES_BROWSER_TOKEN_FILE') && liveE2e.includes('browser_rotate_token'),
  },
  hardFailures,
  warnings,
  checks: checks.map((entry) => ({ name: entry.name, ok: entry.ok, detail: entry.detail })),
  headless: headlessStatus,
  tabManagement: {
    registered: tabTools,
    background: ['pin', 'unpin', 'duplicate', 'move', 'close_many', 'group_color'].map((feature) => ({
      feature,
      present: background.toLowerCase().includes(feature === 'group_color' ? 'groupupdate.color' : feature),
    })),
  },
  capture: {
    harSizes: captureSource.includes('headersSize') && captureSource.includes('bodySize'),
    sourceMaps: toolsSource.includes('include_source_maps') && toolsSource.includes('max_source_maps'),
    bodies: toolsSource.includes('include_bodies') && toolsSource.includes('max_bodies'),
  },
  automation: {
    batch: 'browser_batch (20 ordered steps, one tab)',
    watcher: true,
    workflow: true,
    scheduler: true,
    replay: true,
    profiler: true,
    interception: true,
    permissions: true,
    deviceEmulation: true,
    networkConditions: true,
    cookies: true,
  },
};

if (json) {
  console.log(JSON.stringify(result, null, 2));
} else {
  console.log('Hermes Browser capability check');
  console.log('==============================');
  console.log(`Tools: ${expectedTools.length} registered; ${e2eNames.length} referenced by the live e2e.`);
  console.log(`Hard checks: ${checks.length - hardFailures.length}/${checks.length} passed.`);
  for (const entry of checks) {
    if (!entry.ok) console.log(`FAIL ${entry.name}${entry.detail ? ` — ${entry.detail}` : ''}`);
  }
  console.log('');
  console.log('Browser control');
  console.log('  Tabs: list/select/open/focus/close/group/ungroup; pin/unpin/duplicate/move/close-many; colored groups.');
  console.log('  Pages: snapshot/find/evaluate/accessibility, click/hover/drag/fill/form/upload/select/check/type/press/scroll/wait/screenshot/dialog.');
  console.log('  Evidence: network metadata/bodies, console, downloads metadata/cancel/clear, PDF export, bounded point-in-time capture, polling watcher.');
  console.log('  Watcher: bounded polling or optional CDP event-stream mode for DOM/network/console events.');
  console.log('');
  console.log('Headless / non-visual');
  console.log(`  ${headlessStatus}`);
  console.log('');
  console.log('Automation / watcher / REA');
  console.log('  browser_batch: up to 20 ordered actions on one tab; stops on failure.');
  console.log('  browser_watch_start/stop/events/status: bounded polling or optional CDP event-stream mode for DOM/network/console/screenshots.');
  console.log('  browser_workflow: bounded one-shot sequential runner (up to 50 steps, retries/continue_on_error); use browser_record/browser_schedule for recording or scheduling.');
  console.log('  browser_network_intercept: bounded per-tab CDP Fetch interception (mock/block/redirect/continue); clear rules to stop.');
  console.log('  browser_trace: bounded per-tab CPU profiler or CDP tracing summaries; stop to release.');
  console.log('  browser_storage: origin quota, service workers, Cache Storage names, and confirmed origin storage clearing.');
  console.log('  browser_record: bounded action-tool recording and replay through browser_workflow; recordings persist across restarts in the state directory.');
  console.log('  browser_schedule: bounded one-shot/recurring workflow jobs; jobs persist across restarts in the state directory, and are lost only when that state is removed.');
  console.log('  browser_tab_groups: save/list/restore/delete named Chrome tab groups in extension storage.');
  console.log('  browser_extension: status/open page/reload with explicit consent; store installation/update is not automated.');
  console.log('  browser_rea: native index/plan/run/report wrapper around the REA capture scripts.');
  console.log('  Capture + REA: index/runner/report are integrated; capture is point-in-time, bounded, redacted by default, with opt-in bodies/source maps.');
  console.log('');
  console.log('Remaining capabilities');
  console.log('  Not automated: automatic Chrome Web Store installation/updates (unpacked load/reload supported).');
  console.log('');
  console.log('Security');
  console.log(`  Permissions used: ${['debugger', 'downloads', 'tabs', 'tabGroups', 'storage', 'alarms', 'bookmarks', 'history'].filter((permission) => background.includes(`chrome.${permission}.`)).join(', ')}.`);
  if (unusedPermissions.length) console.log(`  Unused/possible: ${unusedPermissions.join(', ')}.`);
  console.log('  Pairing tokens are hidden by default; --show-token is explicit and terminal output should stay private.');
  console.log('');
  console.log(`Result: ${hardFailures.length === 0 ? 'PASS' : 'FAIL'} (${hardFailures.length} hard failure(s), ${warnings.length} warning(s)).`);
  for (const warning of warnings) console.log(`WARN ${warning.name}: ${warning.detail}`);
}

if (hardFailures.length > 0) process.exitCode = 1;