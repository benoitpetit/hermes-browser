import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';

function withoutFencedCode(markdown) {
  const output = [];
  let fence = null;
  for (const line of String(markdown ?? '').split('\n')) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1]?.slice(0, 3) ?? null;
    if (marker) {
      if (fence === null) fence = marker;
      else if (fence === marker) fence = null;
      continue;
    }
    if (fence === null) output.push(line);
  }
  return output.join('\n');
}

export function slugifyGithub(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .trim()
    .replace(/<[^>]*>/g, '')
    .replace(/[^\p{Letter}\p{Number}\p{Mark}\-_ ]/gu, '')
    .replace(/\s/g, '-');
}

export function collectHeadingSlugs(markdown) {
  const counts = new Map();
  const slugs = [];
  for (const line of withoutFencedCode(markdown).split('\n')) {
    const match = /^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
    if (!match) continue;
    const text = match[1].replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
    const base = slugifyGithub(text);
    const count = counts.get(base) ?? 0;
    counts.set(base, count + 1);
    slugs.push(count === 0 ? base : `${base}-${count}`);
  }
  return slugs;
}

export function extractLinkDestinations(markdown) {
  return [...withoutFencedCode(markdown).matchAll(/!?\[[^\]]*\]\(([^)\n]+)\)/g)]
    .map((match) => match[1].trim())
    .filter(Boolean);
}

function splitDestination(raw) {
  let value = String(raw ?? '').trim();
  if (value.startsWith('<')) {
    const end = value.indexOf('>');
    if (end < 0) return { error: 'unclosed angle-bracket destination' };
    value = value.slice(1, end);
  } else {
    value = value.split(/\s+/)[0] ?? '';
  }
  if (!value || value.startsWith('//') || /^[a-z][a-z0-9+.-]*:/i.test(value)) return null;
  const hash = value.indexOf('#');
  return {
    pathPart: hash < 0 ? value : value.slice(0, hash),
    fragment: hash < 0 ? '' : value.slice(hash + 1),
  };
}

async function isFile(file) {
  try {
    return (await stat(file)).isFile();
  } catch {
    return false;
  }
}

/** Validate local inline Markdown links and GitHub-style heading anchors. */
export async function validateMarkdownLinks(root, relativeFiles) {
  const resolvedRoot = path.resolve(root);
  const problems = [];
  const documents = new Map();
  const load = async (absolute) => {
    if (!documents.has(absolute)) documents.set(absolute, await readFile(absolute, 'utf8'));
    return documents.get(absolute);
  };

  for (const relative of relativeFiles) {
    const source = path.resolve(resolvedRoot, relative);
    const relativeSource = path.relative(resolvedRoot, source) || path.basename(source);
    let markdown;
    try {
      markdown = await load(source);
    } catch (error) {
      problems.push(`${relativeSource}: cannot read Markdown: ${error.message}`);
      continue;
    }
    for (const raw of extractLinkDestinations(markdown)) {
      const destination = splitDestination(raw);
      if (destination === null) continue;
      if (destination.error) {
        problems.push(`${relativeSource}: ${destination.error}: ${raw}`);
        continue;
      }
      let pathPart;
      let fragment;
      try {
        pathPart = decodeURIComponent(destination.pathPart);
        fragment = decodeURIComponent(destination.fragment);
      } catch {
        problems.push(`${relativeSource}: invalid percent-encoding in link: ${raw}`);
        continue;
      }
      const target = pathPart
        ? path.resolve(path.dirname(source), pathPart)
        : source;
      if (target !== resolvedRoot && !target.startsWith(`${resolvedRoot}${path.sep}`)) {
        problems.push(`${relativeSource}: link escapes the repository root: ${raw}`);
        continue;
      }
      if (!(await isFile(target))) {
        problems.push(`${relativeSource}: linked file does not exist: ${raw}`);
        continue;
      }
      if (!fragment) continue;
      if (path.extname(target).toLowerCase() !== '.md') {
        problems.push(`${relativeSource}: cannot validate an anchor on a non-Markdown target: ${raw}`);
        continue;
      }
      const targetMarkdown = await load(target);
      const slugs = collectHeadingSlugs(targetMarkdown);
      const normalizedFragment = fragment.replace(/^user-content-/, '');
      if (!slugs.includes(normalizedFragment)) {
        problems.push(`${relativeSource}: missing anchor #${fragment} in ${path.relative(resolvedRoot, target)}: ${raw}`);
      }
    }
  }
  return problems;
}
