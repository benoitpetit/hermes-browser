import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

const LINUX_COMMANDS = [
  { command: 'google-chrome', name: 'Google Chrome' },
  { command: 'google-chrome-stable', name: 'Google Chrome' },
  { command: 'chrome', name: 'Google Chrome' },
  { command: 'chromium', name: 'Chromium' },
  { command: 'chromium-browser', name: 'Chromium' },
];

const MACOS_APPS = [
  { executable: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', name: 'Google Chrome' },
  { executable: '/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta', name: 'Google Chrome Beta' },
  { executable: '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary', name: 'Google Chrome Canary' },
  { executable: '/Applications/Chromium.app/Contents/MacOS/Chromium', name: 'Chromium' },
];

function windowsApps(env) {
  const programFiles = env.ProgramFiles ?? 'C:\\Program Files';
  const programFilesX86 = env['ProgramFiles(x86)'] ?? path.join(programFiles, '..', 'Program Files (x86)');
  const localAppData = env.LocalAppData ?? path.join(env.HOME ?? process.env.HOME ?? '', 'AppData/Local');
  return [
    { executable: path.join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'), name: 'Google Chrome' },
    { executable: path.join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'), name: 'Google Chrome' },
    { executable: path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'), name: 'Google Chrome' },
    { executable: path.join(programFiles, 'Chromium', 'Application', 'chrome.exe'), name: 'Chromium' },
    { executable: path.join(programFilesX86, 'Chromium', 'Application', 'chrome.exe'), name: 'Chromium' },
  ];
}

function runVersion(run, command, env) {
  const result = run(command, ['--version'], { stdio: 'ignore', env });
  return !result?.error;
}

export function detectBrowser({
  platform = process.platform,
  env = process.env,
  exists = existsSync,
  run = spawnSync,
} = {}) {
  const candidates = [];
  if (platform === 'darwin') {
    candidates.push(...MACOS_APPS);
  } else if (platform === 'win32') {
    candidates.push(...windowsApps(env));
  } else {
    candidates.push(...LINUX_COMMANDS);
  }
  if (platform !== 'linux') candidates.push(...LINUX_COMMANDS);

  for (const candidate of candidates) {
    if (candidate.executable && exists(candidate.executable)) {
      return { installed: true, name: candidate.name, executable: candidate.executable, source: 'local' };
    }
    if (candidate.command && runVersion(run, candidate.command, env)) {
      return { installed: true, name: candidate.name, executable: candidate.command, source: 'PATH' };
    }
  }

  return {
    installed: false,
    candidates: candidates.map((candidate) => candidate.name ?? candidate.command),
  };
}

export function readOsRelease(file = '/etc/os-release') {
  try {
    const parsed = {};
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      const match = line.match(/^([A-Za-z0-9_]+)=(.*)$/);
      if (!match) continue;
      parsed[match[1]] = match[2].replace(/^"|"$/g, '');
    }
    return parsed;
  } catch {
    return {};
  }
}

export function suggestBrowserInstall({
  platform = process.platform,
  osInfo = readOsRelease(),
  hasBrew = false,
  hasWinget = false,
} = {}) {
  if (platform === 'darwin') {
    if (hasBrew) {
      return {
        kind: 'command',
        command: 'brew install --cask google-chrome',
        fallbackUrl: 'https://www.google.com/chrome/',
        note: 'Requires Homebrew. If the command fails, use the Google Chrome download page instead.',
      };
    }
    return {
      kind: 'download',
      url: 'https://www.google.com/chrome/',
      note: 'Install Google Chrome, then run this setup again.',
    };
  }

  if (platform === 'win32') {
    if (hasWinget) {
      return {
        kind: 'command',
        command: 'winget install -e --id Google.Chrome',
        fallbackUrl: 'https://www.google.com/chrome/',
        note: 'Requires winget. If the command fails, use the Google Chrome download page instead.',
      };
    }
    return {
      kind: 'download',
      url: 'https://www.google.com/chrome/',
      note: 'Install Google Chrome, then run this setup again.',
    };
  }

  const family = `${osInfo.ID ?? ''} ${osInfo.ID_LIKE ?? ''}`.toLowerCase();
  if (/(debian|ubuntu|raspbian)/.test(family)) {
    return {
      kind: 'command',
      command: 'sudo apt-get update && sudo apt-get install -y chromium',
      fallbackUrl: 'https://www.google.com/chrome/',
      note: 'Installs Chromium as the fallback browser. If the command fails, use the Google Chrome download page instead.',
    };
  }
  if (/(fedora|centos|rhel|rocky|almalinux)/.test(family)) {
    return {
      kind: 'command',
      command: 'sudo dnf install -y chromium',
      fallbackUrl: 'https://www.google.com/chrome/',
      note: 'Installs Chromium as the fallback browser. If the command fails, use the Google Chrome download page instead.',
    };
  }
  if (/(arch|manjaro)/.test(family)) {
    return {
      kind: 'command',
      command: 'sudo pacman -S --noconfirm chromium',
      fallbackUrl: 'https://www.google.com/chrome/',
      note: 'Installs Chromium as the fallback browser. If the command fails, use the Google Chrome download page instead.',
    };
  }
  if (/opensuse/.test(family)) {
    return {
      kind: 'command',
      command: 'sudo zypper install -y chromium',
      fallbackUrl: 'https://www.google.com/chrome/',
      note: 'Installs Chromium as the fallback browser. If the command fails, use the Google Chrome download page instead.',
    };
  }

  return {
    kind: 'download',
    url: 'https://www.google.com/chrome/',
    note: 'Install Google Chrome or Chromium, then run this setup again.',
  };
}

export function openExternal({
  url,
  browser,
  platform = process.platform,
  spawn: spawnFn = spawn,
} = {}) {
  try {
    if (browser?.executable) {
      const child = spawnFn(browser.executable, [url], { detached: true, stdio: 'ignore' });
      child?.on?.('error', () => {});
      return true;
    }
    if (platform === 'darwin') {
      const child = spawnFn('open', [url], { detached: true, stdio: 'ignore' });
      child?.on?.('error', () => {});
      return true;
    }
    if (platform === 'win32') {
      const child = spawnFn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' });
      child?.on?.('error', () => {});
      return true;
    }
    const child = spawnFn('xdg-open', [url], { detached: true, stdio: 'ignore' });
    child?.on?.('error', () => {});
    return true;
  } catch {
    return false;
  }
}

export async function installSuggestion({
  suggestion,
  openUrl = openExternal,
  log = console.log,
} = {}) {
  if (suggestion.kind === 'download') {
    return openUrl({ url: suggestion.url });
  }

  const child = spawn(suggestion.command, { shell: true, stdio: 'inherit' });
  child?.on?.('error', () => {});
  const code = await new Promise((resolve) => child?.on?.('close', resolve) ?? resolve(1));
  if (code === 0) return true;

  log('The installer command failed.');
  if (suggestion.fallbackUrl) await openUrl({ url: suggestion.fallbackUrl });
  return false;
}

export function extensionOptionsUrl(extensionId) {
  return `chrome-extension://${extensionId}/options.html`;
}

export function copyToClipboard({
  text,
  platform = process.platform,
  spawn: spawnFn = spawnSync,
} = {}) {
  const value = String(text ?? '');
  if (!value) return false;
  const commands = platform === 'darwin'
    ? [['pbcopy', []]]
    : platform === 'win32'
      ? [['clip.exe', []]]
      : [['wl-copy', []], ['xclip', ['-selection', 'clipboard']], ['xsel', ['--clipboard', '--input']]];
  for (const [command, args] of commands) {
    try {
      const result = spawnFn(command, args, { input: value, stdio: ['pipe', 'ignore', 'ignore'] });
      if (result?.status === 0) return true;
    } catch {
      // Try the next platform clipboard helper.
    }
  }
  return false;
}