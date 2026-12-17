import { randomBytes, timingSafeEqual } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { isExtensionOrigin } from './bridge-core.mjs';

export const BRIDGE_WEBSOCKET_PROTOCOL = 'hermes-browser-v1';
const PAIRING_TOKEN_PATTERN = /^[0-9a-f]{64}$/;

export function isValidPairingToken(token) {
  return typeof token === 'string' && PAIRING_TOKEN_PATTERN.test(token);
}

export function resolvePairingTokenPath({ env = process.env, homeDirectory = homedir() } = {}) {
  if (Object.hasOwn(env, 'HERMES_BROWSER_TOKEN')) return null;
  const defaultTokenFile = path.join(homeDirectory, '.hermes', 'hermes-browser', 'bridge-token');
  return path.resolve(env.HERMES_BROWSER_TOKEN_FILE || defaultTokenFile);
}

export function isPairingTokenConfigured({ env = process.env, homeDirectory = homedir() } = {}) {
  if (Object.hasOwn(env, 'HERMES_BROWSER_TOKEN')) return isValidPairingToken(env.HERMES_BROWSER_TOKEN);
  try {
    return isValidPairingToken(readFileSync(resolvePairingTokenPath({ env, homeDirectory }), 'utf8').trim());
  } catch {
    return false;
  }
}

export function isAuthorizedBridgeRequest({ origin, extensionId, protocolHeader, pairingToken }) {
  if (!isExtensionOrigin(origin, extensionId) || !isValidPairingToken(pairingToken)) return false;
  if (typeof protocolHeader !== 'string') return false;

  const protocols = protocolHeader.split(',').map((protocol) => protocol.trim());
  if (protocols.length !== 2 || new Set(protocols).size !== 2) return false;
  if (protocols.filter((protocol) => protocol === BRIDGE_WEBSOCKET_PROTOCOL).length !== 1) return false;

  const tokenProtocol = protocols.find((protocol) => protocol.startsWith('hb.'));
  const match = tokenProtocol?.match(/^hb\.([0-9a-f]{64})$/);
  if (!match) return false;
  return timingSafeEqual(Buffer.from(match[1], 'hex'), Buffer.from(pairingToken, 'hex'));
}

export function selectBridgeProtocol(protocols) {
  return protocols instanceof Set && protocols.has(BRIDGE_WEBSOCKET_PROTOCOL)
    ? BRIDGE_WEBSOCKET_PROTOCOL
    : false;
}

export function loadOrCreatePairingToken({ env = process.env, homeDirectory = homedir() } = {}) {
  if (Object.hasOwn(env, 'HERMES_BROWSER_TOKEN')) {
    if (!isValidPairingToken(env.HERMES_BROWSER_TOKEN)) {
      throw new Error('HERMES_BROWSER_TOKEN must be exactly 64 lowercase hexadecimal characters.');
    }
    return env.HERMES_BROWSER_TOKEN;
  }

  const tokenFile = resolvePairingTokenPath({ env, homeDirectory });
  if (!tokenFile) return env.HERMES_BROWSER_TOKEN;
  const usingDefaultPath = !Object.hasOwn(env, 'HERMES_BROWSER_TOKEN_FILE');
  const directory = path.dirname(tokenFile);
  let directoryStat;
  try {
    directoryStat = lstatSync(directory);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (directoryStat && (!directoryStat.isDirectory() || directoryStat.isSymbolicLink())) {
    throw new Error('The bridge token directory must be a real directory.');
  }
  const tokenFileStat = inspectExistingTokenFile(tokenFile);
  if (tokenFileStat && directoryStat && usingDefaultPath && (directoryStat.mode & 0o077) !== 0) {
    throw new Error('The existing bridge token store is not private. Rotate the token and re-pair the extension.');
  }

  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (!directoryStat || usingDefaultPath) {
    chmodSync(directory, 0o700);
  } else if ((directoryStat.mode & 0o777) !== 0o700) {
    throw new Error('The bridge token directory must have mode 0700.');
  }

  createTokenFile(tokenFile);
  return readExistingToken(tokenFile);
}

function prepareTokenDirectory(directory) {
  let directoryStat;
  try {
    directoryStat = lstatSync(directory);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    chmodSync(directory, 0o700);
    return { directoryCreated: true, permissionsNormalized: false };
  }
  if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) {
    throw new Error('The bridge token directory must be a real directory.');
  }
  let permissionsNormalized = false;
  if ((directoryStat.mode & 0o077) !== 0) {
    try {
      chmodSync(directory, 0o700);
      permissionsNormalized = true;
    } catch {
      throw new Error('The bridge token directory is not private and could not be set to 0700. Fix its permissions, then rotate the token again.');
    }
  }
  return { directoryCreated: false, permissionsNormalized };
}

function assertRegularTokenFile(tokenFile) {
  let fileStat;
  try {
    fileStat = lstatSync(tokenFile);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  if (!fileStat.isFile() || fileStat.isSymbolicLink()) {
    throw new Error('The bridge token file must be a regular file, not a symlink or directory. Replace it before rotating.');
  }
}

/**
 * Replace the local pairing token with a new one. The old token is invalid as soon as the
 * replacement is renamed into place; callers must restart the MCP server/bridge and re-pair
 * the extension before using the new token.
 */
export function rotatePairingToken({ env = process.env, homeDirectory = homedir() } = {}) {
  if (Object.hasOwn(env, 'HERMES_BROWSER_TOKEN')) {
    throw new Error('Cannot rotate while HERMES_BROWSER_TOKEN is set; unset it or use a token file.');
  }
  const tokenFile = resolvePairingTokenPath({ env, homeDirectory });
  if (!tokenFile) throw new Error('No token file is available for rotation.');
  const { directoryCreated, permissionsNormalized } = prepareTokenDirectory(path.dirname(tokenFile));
  assertRegularTokenFile(tokenFile);

  const temporaryFile = `${tokenFile}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
  const token = randomBytes(32).toString('hex');
  const descriptor = openSync(temporaryFile, 'wx', 0o600);
  try {
    writeFileSync(descriptor, `${token}\n`, 'utf8');
    fsyncSync(descriptor);
  } catch (error) {
    closeSync(descriptor);
    unlinkSync(temporaryFile);
    throw error;
  }
  closeSync(descriptor);

  try {
    renameSync(temporaryFile, tokenFile);
    chmodSync(tokenFile, 0o600);
  } catch (error) {
    try {
      unlinkSync(temporaryFile);
    } catch {
      // Best effort: the temporary file must not be left behind.
    }
    throw error;
  }

  return {
    token,
    tokenPath: tokenFile,
    directoryCreated,
    directoryPermissionsNormalized: permissionsNormalized,
  };
}

function createTokenFile(tokenFile) {
  const temporaryFile = `${tokenFile}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
  const token = randomBytes(32).toString('hex');
  const descriptor = openSync(temporaryFile, 'wx', 0o600);
  try {
    writeFileSync(descriptor, `${token}\n`, 'utf8');
    fsyncSync(descriptor);
  } catch (error) {
    closeSync(descriptor);
    unlinkSync(temporaryFile);
    throw error;
  }
  closeSync(descriptor);

  try {
    linkSync(temporaryFile, tokenFile);
    chmodSync(tokenFile, 0o600);
    return true;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    return false;
  } finally {
    unlinkSync(temporaryFile);
  }
}

function inspectExistingTokenFile(tokenFile) {
  let fileStat;
  try {
    fileStat = lstatSync(tokenFile);
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
  if (!fileStat.isFile() || fileStat.isSymbolicLink()) {
    throw new Error('The bridge token file must be a regular file.');
  }
  if ((fileStat.mode & 0o077) !== 0) {
    throw new Error('The existing bridge token store is not private. Rotate the token and re-pair the extension.');
  }
  return fileStat;
}

function readExistingToken(tokenFile) {
  inspectExistingTokenFile(tokenFile);
  chmodSync(tokenFile, 0o600);
  const token = readFileSync(tokenFile, 'utf8').trim();
  if (!isValidPairingToken(token)) {
    throw new Error('The bridge token file must contain exactly 64 lowercase hexadecimal characters.');
  }
  return token;
}
