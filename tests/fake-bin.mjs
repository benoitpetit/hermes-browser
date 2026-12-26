import { chmod, mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

const shellQuote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;
const cmdQuote = (value) => {
  const text = String(value);
  if (text.includes('"')) throw new Error('Windows fixture paths cannot contain double quotes.');
  return `"${text.replaceAll('%', '%%')}"`;
};

/** Write one Node behavior with native POSIX and Windows command wrappers. */
export async function writeFakeExecutable(directory, name, source) {
  if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) || name === '.' || name === '..') {
    throw new Error('Invalid fake executable name.');
  }
  if (typeof source !== 'string' || !source) throw new TypeError('Fake executable source is required.');
  await mkdir(directory, { recursive: true });
  const script = path.join(directory, `${name}.cjs`);
  const posix = path.join(directory, name);
  const windows = path.join(directory, `${name}.cmd`);
  await writeFile(script, source);
  await writeFile(posix, `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(script)} "$@"\n`);
  await chmod(posix, 0o755);
  await writeFile(windows, `@echo off\r\n${cmdQuote(process.execPath)} ${cmdQuote(script)} %*\r\nexit /b %ERRORLEVEL%\r\n`);
  return { posix, windows, script };
}

/** Use a privilege-compatible directory junction where Windows requires it. */
export async function linkDirectory(target, link, {
  platform = process.platform,
  symlinkImpl = symlink,
} = {}) {
  if (typeof target !== 'string' || !target || typeof link !== 'string' || !link) {
    throw new TypeError('Directory link target and path are required.');
  }
  const type = platform === 'win32' ? 'junction' : 'dir';
  await symlinkImpl(target, link, type);
  return { target, link, type };
}
