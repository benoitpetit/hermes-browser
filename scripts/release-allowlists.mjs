import path from 'node:path';
import { inspectAllowlist } from './zip.mjs';

// Explicit release inputs. Adding a file to a directory does not add it to a
// release; the corresponding reviewed list entry is required.
export const EXTENSION_ALLOWLIST = Object.freeze([
  'actions.mjs',
  'background.js',
  'batch.mjs',
  'bookmarks.mjs',
  'bridge-transport.mjs',
  'cookie-policy.mjs',
  'cookies.mjs',
  'downloads.mjs',
  'emulation.mjs',
  'extension-misc.mjs',
  'frame-targets.mjs',
  'helpers.mjs',
  'history.mjs',
  'icons/icon128.png',
  'icons/icon16.png',
  'icons/icon32.png',
  'icons/icon48.png',
  'manifest.json',
  'metadata-policy.mjs',
  'navigation.mjs',
  'network-conditions.mjs',
  'network-intercept.mjs',
  'observe.mjs',
  'options.html',
  'options.js',
  'page-controls.mjs',
  'page-query.mjs',
  'pdf.mjs',
  'request-log.mjs',
  'result-bounds.mjs',
  'runtime-capture.mjs',
  'runtime-trace-alias.mjs',
  'runtime-trace-bounds-policy.mjs',
  'runtime-trace-deadlines-policy.mjs',
  'sec13-policy.mjs',
  'sessions.mjs',
  'storage-kv-handler.mjs',
  'storage-kv.mjs',
  'tab-groups.mjs',
  'tab-policy.mjs',
  'tabs.mjs',
  'upload-policy.mjs',
  'url-policy.mjs',
  'visual-actions.mjs',
  'visual-overlay.mjs',
  'windows.mjs',
  'ws-interceptor.mjs',
]);

export const SKILL_ALLOWLIST = Object.freeze([
  'hermes-browser-setup/SKILL.md',
  'hermes-browser/SKILL.md',
  'hermes-browser/references/browser-triage.md',
  'hermes-browser/references/demo-fixture.md',
  'hermes-browser/references/google-cloud-api-key.md',
  'hermes-browser/references/page-assets.md',
  'hermes-browser/templates/demo-fixture.html',
]);

export async function preflightAllowlist(rootDirectory, relativeFiles, options = {}) {
  const inspected = await inspectAllowlist(rootDirectory, relativeFiles, options);
  return inspected.files.map((entry) => entry.name);
}

export async function preflightReleaseAllowlists(root, options = {}) {
  const [extension, skills] = await Promise.all([
    preflightAllowlist(path.join(root, 'extension'), EXTENSION_ALLOWLIST, options),
    preflightAllowlist(path.join(root, 'skills'), SKILL_ALLOWLIST, options),
  ]);
  const skillDirs = [...new Set(SKILL_ALLOWLIST.map((file) => file.split('/')[0]))].sort();
  for (const name of skillDirs) {
    if (!SKILL_ALLOWLIST.includes(`${name}/SKILL.md`)) {
      throw new Error(`release skill ${name} is missing its allowlisted SKILL.md`);
    }
  }
  return { extension, skills, skillDirs };
}
