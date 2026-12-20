import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { createBrowserTools } from '../src/browser-tools.mjs';
import { expectedTools } from './expected-tools.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const SCHEMA_PATH = path.join(root, 'docs/schemas/tools.schema.json');
export const CONTRACT_VERSION = 'hermes-browser-tools/1';

function fakeBroker() {
  return {
    agentTabIds: new Set(),
    status: () => ({ connected: false, attachedTabs: [] }),
    request: async (method, params) => ({ method, params }),
  };
}

function toJsonSchema(inputSchema) {
  const schema = inputSchema && typeof inputSchema.safeParse === 'function'
    ? inputSchema
    : z.object(inputSchema ?? {});
  const json = z.toJSONSchema(schema);
  delete json.$schema;
  return json;
}

export function buildSchemaDocument({ version } = {}) {
  const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
  const tools = createBrowserTools(fakeBroker());
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    contract: CONTRACT_VERSION,
    version: version ?? pkg.version,
    tool_count: expectedTools.length,
    policy: {
      additive: 'Within a contract version, tool names, annotations and result shapes evolve additively; existing fields are not renamed or removed.',
      deprecation: 'A renamed or removed tool requires a new contract version (hermes-browser-tools/2) and a documented deprecation period of at least one minor release.',
      compatibility: 'A newer server with an older extension returns a clear error for unknown extension methods; tools stay additive across 0.2.x.',
      live_coverage: 'Every tool must be referenced by the live E2E suite or listed as an explicit OS-GUI exception in scripts/expected-tools.mjs.',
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
}

export function schemaDocumentText() {
  return `${JSON.stringify(buildSchemaDocument(), null, 2)}\n`;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const check = process.argv.includes('--check');
  const text = schemaDocumentText();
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
