import { isDeepStrictEqual } from 'node:util';

export function extractToolRows(markdown) {
  const rows = [];
  for (const [index, line] of String(markdown ?? '').split('\n').entries()) {
    const match = /^\|\s*`(browser_[a-z0-9_]+)`\s*\|(.*)\|\s*$/.exec(line);
    if (match) rows.push({ name: match[1], purpose: match[2].trim(), line: index + 1 });
  }
  return rows;
}

export function extractReadmeToolBlock(markdown) {
  const match = /<details>\s*<summary>All\s+(\d+)\s+tool names\b[\s\S]*?<\/summary>([\s\S]*?)<\/details>/i.exec(String(markdown ?? ''));
  if (!match) return null;
  return {
    declaredCount: Number(match[1]),
    names: [...match[2].matchAll(/`(browser_[a-z0-9_]+)`/g)].map((entry) => entry[1]),
  };
}

function duplicates(names) {
  const seen = new Set();
  const repeated = new Set();
  for (const name of names) {
    if (seen.has(name)) repeated.add(name);
    seen.add(name);
  }
  return [...repeated].sort();
}

/** Validate documentation structure against the live registry and exported artifact. */
export function evaluateToolDocumentation({
  expectedTools,
  registry,
  schema,
  readme,
  toolsDoc,
  linkProblems = [],
}) {
  const failures = [...linkProblems];
  const rows = extractToolRows(toolsDoc);
  const rowNames = rows.map((row) => row.name);
  const missingToolsDoc = expectedTools.filter((name) => !rowNames.includes(name));
  const unknownToolsDoc = [...new Set(rowNames.filter((name) => !expectedTools.includes(name)))].sort();
  const duplicateToolsDoc = duplicates(rowNames);
  const emptyPurposes = rows.filter((row) => !row.purpose).map((row) => row.name);
  if (missingToolsDoc.length) failures.push(`docs/tools.md missing tool rows: ${missingToolsDoc.join(', ')}`);
  if (unknownToolsDoc.length) failures.push(`docs/tools.md unknown tool rows: ${unknownToolsDoc.join(', ')}`);
  if (duplicateToolsDoc.length) failures.push(`docs/tools.md duplicate tool rows: ${duplicateToolsDoc.join(', ')}`);
  if (emptyPurposes.length) failures.push(`docs/tools.md empty tool purposes: ${emptyPurposes.join(', ')}`);
  if (!toolsDoc.includes(`**${expectedTools.length} MCP tools**`)) failures.push(`docs/tools.md does not declare the canonical ${expectedTools.length}-tool count`);

  const readmeBlock = extractReadmeToolBlock(readme);
  const readmeNames = readmeBlock?.names ?? [];
  const missingReadme = expectedTools.filter((name) => !readmeNames.includes(name));
  const unknownReadme = [...new Set(readmeNames.filter((name) => !expectedTools.includes(name)))].sort();
  const duplicateReadme = duplicates(readmeNames);
  if (!readmeBlock) failures.push('README is missing its structured all-tools details block');
  if (missingReadme.length) failures.push(`README missing tools: ${missingReadme.join(', ')}`);
  if (unknownReadme.length) failures.push(`README unknown tools: ${unknownReadme.join(', ')}`);
  if (duplicateReadme.length) failures.push(`README duplicate tools: ${duplicateReadme.join(', ')}`);
  if (readmeBlock?.declaredCount !== expectedTools.length) failures.push(`README details block declares ${readmeBlock?.declaredCount ?? 'no'} tools instead of ${expectedTools.length}`);
  if (!new RegExp(`\\b${expectedTools.length}\\s+MCP tools\\b`).test(readme)) failures.push(`README does not declare ${expectedTools.length} MCP tools`);

  const schemaTools = Array.isArray(schema?.tools) ? schema.tools : [];
  const schemaNames = schemaTools.map((tool) => tool?.name);
  const contractMismatches = [];
  if (schema?.tool_count !== expectedTools.length) contractMismatches.push(`schema tool_count=${String(schema?.tool_count)}`);
  if (!isDeepStrictEqual(schemaNames, expectedTools)) contractMismatches.push('schema tool names/order differ from the canonical registry');
  for (const name of expectedTools) {
    const actual = registry.get(name);
    const exported = schemaTools.find((tool) => tool?.name === name);
    if (!actual || !exported) {
      contractMismatches.push(`${name}: missing actual or exported contract`);
      continue;
    }
    if (actual.description !== exported.description) contractMismatches.push(`${name}: description drift`);
    if (!isDeepStrictEqual(actual.annotations, exported.annotations)) contractMismatches.push(`${name}: annotation drift`);
    if (!isDeepStrictEqual(actual.inputSchema, exported.inputSchema)) contractMismatches.push(`${name}: input schema drift`);
  }
  if (contractMismatches.length) failures.push(`exported contract mismatch: ${contractMismatches.join(', ')}`);

  return {
    schema: 'hermes-browser-tool-docs/2',
    mode: 'structured-docs-registry-schema-links',
    ok: failures.length === 0,
    tools: expectedTools.length,
    documentedRows: rows.length,
    missingReadme,
    missingToolsDoc,
    unknownReadme,
    unknownToolsDoc,
    duplicateReadme,
    duplicateToolsDoc,
    emptyPurposes,
    contractMismatches,
    linkProblems: [...linkProblems],
    failures,
  };
}
