import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_VERSION,
  chromeBinaryPath,
  platformTarget,
} from '../scripts/fetch-chrome-for-testing.mjs';

const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../scripts/fetch-chrome-for-testing.mjs');

test('fetch-chrome-for-testing builds the platform binary path', () => {
  const target = platformTarget();
  assert.equal(
    chromeBinaryPath('/out', '1.2.3', target),
    path.join('/out', '1.2.3', target.directory, target.binary),
  );
});

test('fetch-chrome-for-testing reuses an extracted build', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cf-chrome-'));
  const binary = chromeBinaryPath(dir, DEFAULT_VERSION, platformTarget());
  mkdirSync(path.dirname(binary), { recursive: true });
  writeFileSync(binary, '#!/bin/sh\nexit 0\n');
  chmodSync(binary, 0o755);
  const output = execFileSync(process.execPath, [script, dir, DEFAULT_VERSION], { encoding: 'utf8' }).trim();
  assert.equal(output, binary);
});