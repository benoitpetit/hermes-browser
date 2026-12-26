import { lstat, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { deflateRawSync } from 'node:zlib';

export const ZIP_LIMITS = Object.freeze({
  archiveBytes: 32 * 1024 * 1024,
  entryBytes: 16 * 1024 * 1024,
  totalEntryBytes: 128 * 1024 * 1024,
  entries: 4096,
});

const CRC_TABLE = Array.from({ length: 256 }, (_, value) => {
  let crc = value;
  for (let bit = 0; bit < 8; bit += 1) crc = (crc & 1) ? (0xedb88320 ^ (crc >>> 1)) : (crc >>> 1);
  return crc >>> 0;
});

export function crc32(data) {
  let crc = 0xffffffff;
  for (const byte of data) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

export function validateArchiveEntryName(value) {
  if (typeof value !== 'string' || !value || value.length > 4096 || /[\0-\x1f\x7f\\]/.test(value)) {
    throw new Error('archive entry has an invalid or ambiguous path');
  }
  if (value.startsWith('/') || path.posix.isAbsolute(value) || path.win32.isAbsolute(value) || /^[a-zA-Z]:/.test(value)) {
    throw new Error(`archive absolute path rejected: ${value}`);
  }
  const directory = value.endsWith('/');
  const parts = value.split('/');
  if (directory) parts.pop();
  if (!parts.length || parts.some((part) => !part || part === '.' || part === '..')) {
    throw new Error(`archive traversal rejected: ${value}`);
  }
  const normalized = parts.join('/');
  if (path.posix.normalize(normalized) !== normalized) throw new Error(`archive traversal rejected: ${value}`);
  return { name: normalized, directory };
}

/** Validate writer inputs without preventing intentionally malformed test fixtures. */
export function validateZipEntries(entries) {
  if (!Array.isArray(entries) || entries.length > ZIP_LIMITS.entries) {
    throw new Error(`archive entries exceed the ${ZIP_LIMITS.entries}-entry limit`);
  }
  const identities = new Map();
  let totalBytes = 0;
  for (const entry of entries) {
    const { name, directory: trailingDirectory } = validateArchiveEntryName(entry?.name);
    const directory = entry.directory ?? trailingDirectory;
    if (directory !== trailingDirectory) throw new Error(`archive entry type/path mismatch: ${entry.name}`);
    const mode = entry.mode ?? (directory ? 0o40755 : 0o100644);
    const fileType = mode & 0o170000;
    if (fileType === 0o120000) throw new Error(`archive symlink entry rejected: ${entry.name}`);
    if (![0, 0o100000, 0o040000].includes(fileType)) throw new Error(`archive special-file entry rejected: ${entry.name}`);
    if ((fileType === 0o100000 && directory) || (fileType === 0o040000 && !directory)) {
      throw new Error(`archive entry type/path mismatch: ${entry.name}`);
    }
    const identity = name.toLowerCase();
    if (identities.has(identity)) throw new Error(`duplicate or case-colliding archive entry: ${name}`);
    identities.set(identity, directory ? 'directory' : 'file');
    const size = entry.size ?? entry.data?.length;
    if (!Number.isInteger(size) || size < 0) throw new Error(`archive entry has an invalid size: ${name}`);
    if (directory && size !== 0) throw new Error(`archive directory entry carries data: ${name}`);
    if (size > ZIP_LIMITS.entryBytes) throw new Error(`archive entry exceeds size limit: ${name}`);
    totalBytes += size;
    if (totalBytes > ZIP_LIMITS.totalEntryBytes) throw new Error('archive total uncompressed size exceeds limit');
  }
  for (const identity of identities.keys()) {
    const parts = identity.split('/');
    for (let index = 1; index < parts.length; index += 1) {
      const parent = parts.slice(0, index).join('/');
      if (identities.get(parent) === 'file') throw new Error(`archive file/directory collision: ${identity}`);
    }
  }
  return true;
}

/** Low-level deterministic ZIP writer; callers choose whether to validate inputs. */
export function makeZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data ?? '');
    const directory = entry.name.endsWith('/');
    const mode = entry.mode ?? (directory ? 0o40755 : 0o100644);
    const checksum = crc32(data);
    const method = entry.compress && !directory ? 8 : 0;
    const payload = method === 8 ? deflateRawSync(data) : data;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, payload);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE((((mode << 16) >>> 0) | (directory ? 0x10 : 0)) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.length + name.length + payload.length;
  }
  const centralDirectory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralDirectory, end]);
}

/** Create a deterministic archive without following links or special files. */
export async function createZipFromDirectory(rootDirectory, {
  lstatImpl = lstat,
  readdirImpl = readdir,
  readFileImpl = readFile,
  makeZipImpl = makeZip,
} = {}) {
  const root = path.resolve(rootDirectory);
  const rootStats = await lstatImpl(root);
  if ((rootStats.mode & 0o170000) !== 0o040000) throw new Error('ZIP source root must be a real directory, not a symlink.');
  const entries = [];
  let projectedBytes = 0;
  const walk = async (directory, relative = '') => {
    const children = await readdirImpl(directory, { withFileTypes: true });
    children.sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
    for (const child of children) {
      if (entries.length >= ZIP_LIMITS.entries) throw new Error(`archive entries exceed the ${ZIP_LIMITS.entries}-entry limit`);
      const absolute = path.join(directory, child.name);
      const name = relative ? `${relative}/${child.name}` : child.name;
      const stats = await lstatImpl(absolute);
      const fileType = stats.mode & 0o170000;
      if (fileType === 0o040000) {
        entries.push({ name: `${name}/`, data: Buffer.alloc(0), mode: stats.mode });
        await walk(absolute, name);
        continue;
      }
      if (fileType !== 0o100000) {
        // Preserve the type for the validator's explicit symlink/special error;
        // never follow it and never read its target.
        entries.push({ name, data: Buffer.alloc(0), mode: stats.mode });
        continue;
      }
      if (Number.isInteger(stats.size)) {
        if (stats.size > ZIP_LIMITS.entryBytes) throw new Error(`archive entry exceeds size limit: ${name}`);
        projectedBytes += stats.size;
        if (projectedBytes > ZIP_LIMITS.totalEntryBytes) throw new Error('archive total uncompressed size exceeds limit');
      }
      const data = await readFileImpl(absolute);
      entries.push({ name, data, mode: stats.mode, size: stats.size });
    }
  };
  await walk(root);
  validateZipEntries(entries);
  const archive = await makeZipImpl(entries);
  if (!Buffer.isBuffer(archive) || archive.length > ZIP_LIMITS.archiveBytes) {
    throw new Error(`archive exceeds the ${ZIP_LIMITS.archiveBytes}-byte limit`);
  }
  return archive;
}

/** Inspect only explicit allowlist inputs; never walk or read unlisted files. */
export async function inspectAllowlist(rootDirectory, relativeFiles, { lstatImpl = lstat } = {}) {
  if (!Array.isArray(relativeFiles) || relativeFiles.length === 0
    || relativeFiles.length > ZIP_LIMITS.entries) {
    throw new Error(`allowlist must contain between 1 and ${ZIP_LIMITS.entries} files`);
  }
  const root = path.resolve(rootDirectory);
  const rootStats = await lstatImpl(root);
  if ((rootStats.mode & 0o170000) !== 0o040000) {
    throw new Error('allowlist source root must be a real directory, not a symlink');
  }
  const identities = new Set();
  const files = [];
  const directories = new Map();
  let totalBytes = 0;
  for (const input of relativeFiles) {
    const { name, directory } = validateArchiveEntryName(input);
    if (directory || name !== input) throw new Error(`allowlist entry is not a canonical file path: ${input}`);
    const identity = name.toLowerCase();
    if (identities.has(identity)) throw new Error(`duplicate or case-colliding allowlist entry: ${name}`);
    identities.add(identity);
    const parts = name.split('/');
    for (let index = 1; index < parts.length; index += 1) {
      const parentName = parts.slice(0, index).join('/');
      if (directories.has(parentName)) continue;
      const parentPath = path.join(root, ...parts.slice(0, index));
      const stats = await lstatImpl(parentPath);
      if ((stats.mode & 0o170000) !== 0o040000) {
        throw new Error(`allowlist parent must be a real directory: ${parentName}`);
      }
      directories.set(parentName, { name: parentName, absolute: parentPath, stats });
    }
    const absolute = path.join(root, ...parts);
    const stats = await lstatImpl(absolute);
    const fileType = stats.mode & 0o170000;
    if (fileType === 0o120000) throw new Error(`allowlist symlink entry rejected: ${name}`);
    if (fileType !== 0o100000) throw new Error(`allowlist special-file entry rejected: ${name}`);
    if (!Number.isInteger(stats.size) || stats.size < 0 || stats.size > ZIP_LIMITS.entryBytes) {
      throw new Error(`allowlist entry has an invalid size: ${name}`);
    }
    totalBytes += stats.size;
    if (totalBytes > ZIP_LIMITS.totalEntryBytes) throw new Error('allowlist total uncompressed size exceeds limit');
    files.push({ name, absolute, stats });
  }
  if (files.length + directories.size > ZIP_LIMITS.entries) {
    throw new Error(`allowlist entries exceed the ${ZIP_LIMITS.entries}-entry limit`);
  }
  files.sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
  return {
    root,
    files,
    directories: [...directories.values()].sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0),
  };
}

/** Create a deterministic ZIP while reading only explicitly listed files. */
export async function createZipFromFiles(rootDirectory, relativeFiles, {
  lstatImpl = lstat,
  readFileImpl = readFile,
  makeZipImpl = makeZip,
} = {}) {
  const inspected = await inspectAllowlist(rootDirectory, relativeFiles, { lstatImpl });
  const entries = inspected.directories.map((entry) => ({
    name: `${entry.name}/`,
    data: Buffer.alloc(0),
    mode: entry.stats.mode,
  }));
  for (const entry of inspected.files) {
    const data = await readFileImpl(entry.absolute);
    entries.push({ name: entry.name, data, mode: entry.stats.mode, size: entry.stats.size });
  }
  entries.sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
  validateZipEntries(entries);
  const archive = await makeZipImpl(entries);
  if (!Buffer.isBuffer(archive) || archive.length > ZIP_LIMITS.archiveBytes) {
    throw new Error(`archive exceeds the ${ZIP_LIMITS.archiveBytes}-byte limit`);
  }
  return archive;
}
