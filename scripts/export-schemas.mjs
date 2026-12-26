import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { createBrowserTools } from '../src/browser-tools.mjs';
import { expectedTools } from './expected-tools.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const SCHEMA_PATH = path.join(root, 'docs/schemas/tools.schema.json');
export const CONTRACT_VERSION = 'hermes-browser-tools/3';

function fakeBroker() {
  return {
    agentTabIds: new Set(),
    status: () => ({ connected: false, attachedTabs: [] }),
    request: async (method, params) => ({ method, params }),
  };
}

export function toJsonSchema(inputSchema) {
  const schema = inputSchema && typeof inputSchema.safeParse === 'function'
    ? inputSchema
    : z.object(inputSchema ?? {});
  const json = z.toJSONSchema(schema);
  delete json.$schema;
  return json;
}

export async function buildSchemaDocument({ version } = {}) {
  const temporaryHome = mkdtempSync(path.join(tmpdir(), 'hermes-browser-schema-'));
  const schemaEnv = { ...process.env };
  for (const key of Object.keys(schemaEnv)) {
    if (key.startsWith('HERMES_BROWSER_') || key.startsWith('NODE_TEST_')) delete schemaEnv[key];
  }
  let tools;
  try {
    tools = createBrowserTools(fakeBroker(), {
      homeDirectory: temporaryHome,
      env: schemaEnv,
      extensionId: 'fljmlgmegdhccacggimenpjgpghifmoh',
      port: 8766,
      stateDir: path.join(temporaryHome, 'state'),
      auditDir: path.join(temporaryHome, 'audit'),
      audit: false,
      tokenConfigured: false,
    });
    await tools.ready;
    const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
    return {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      contract: CONTRACT_VERSION,
      version: version ?? pkg.version,
      tool_count: expectedTools.length,
      policy: {
        additive: 'Within a contract version, tool names, annotations and result shapes evolve additively; existing fields are not renamed or removed.',
        deprecation: 'Contract v3 rollout is deferred until at least one minor release containing the deprecation notice and docs/migration-v3.md has been published and the full migration window has elapsed. Future breaking changes require another contract version and the same documented deprecation rule.',
        compatibility: 'hermes-browser-tools/3 requires authenticated ephemeral CDP and stable targets, explicit confirmed tab attachment, pinned offline REA, the full local SEC-13 destructive-confirmation matrix, and memory-only persist:false watchers. Calls written for contract v2 must be migrated as documented in docs/migration-v3.md; server and extension must be updated together. Earlier v2 exceptions remain separate in docs/migration-v2.md.',
        live_coverage: 'Every tool requires a successful non-dry-run invocation in the fresh post-cleanup live E2E report. browser_downloads_show is the sole OS-GUI exception and must have zero invocations. Only scripts/run-live-e2e.mjs consumes that runtime report; npm test and capability-check never consume it.',
      },
      tools: expectedTools.map((name) => {
        const tool = tools.get(name);
        if (!tool) throw new Error(`Tool registry is missing ${name}.`);
        return {
          name,
          description: tool.description,
          annotations: tool.annotations ?? {},
          inputSchema: toJsonSchema(tool.inputSchema),
        };
      }),
    };
  } finally {
    try { await tools?.dispose(); } finally {
      rmSync(temporaryHome, { recursive: true, force: true });
    }
  }
}

export async function schemaDocumentText() {
  return `${JSON.stringify(await buildSchemaDocument(), null, 2)}\n`;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const check = process.argv.includes('--check');
  const text = await schemaDocumentText();
  if (check) {
    if (!existsSync(SCHEMA_PATH)) {
      console.error(`Schema file missing: ${SCHEMA_PATH}. Run npm run export:schemas.`);
      process.exit(1);
    }
    const current = readFileSync(SCHEMA_PATH, 'utf8');
    if (current !== text) {
      console.error('Tool schema is out of date. Run npm run export:schemas and commit docs/schemas/tools.schema.json.');
      process.exit(1);
    }
    console.log(`Schema check OK: ${SCHEMA_PATH} (${expectedTools.length} tools, ${CONTRACT_VERSION}).`);
  } else {
    mkdirSync(path.dirname(SCHEMA_PATH), { recursive: true });
    writeFileSync(SCHEMA_PATH, text);
    console.log(`Wrote ${SCHEMA_PATH} (${expectedTools.length} tools, ${CONTRACT_VERSION}).`);
  }
}
