const HEADING = /^## \[([^\]\n]+)\](?:[\t ]+—[\t ]*([^\n]+))?[\t ]*$/gm;
const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;

/** Parse level-two release headings while retaining exact source slices. */
export function parseChangelog(content) {
  const text = String(content ?? '');
  const headings = [...text.matchAll(HEADING)].map((match) => ({
    version: match[1],
    status: match[2]?.trim() || null,
    start: match.index,
    headingEnd: match.index + match[0].length,
  }));
  return headings.map((heading, index) => {
    const end = headings[index + 1]?.start ?? text.length;
    return {
      version: heading.version,
      status: heading.status,
      start: heading.start,
      end,
      body: text.slice(heading.headingEnd, end).trim(),
    };
  });
}

export function findChangelogSection(content, version) {
  return parseChangelog(content).find((section) => section.version === String(version)) ?? null;
}

/** Promote Unreleased to next and put both above every released section. */
export function promoteChangelog(content, next) {
  const text = String(content ?? '');
  const sections = parseChangelog(text);
  const unreleased = sections.filter((section) => section.version === 'Unreleased');
  if (unreleased.length !== 1) throw new Error('CHANGELOG.md must have exactly one [Unreleased] section');
  if (sections.some((section) => section.version === next)) throw new Error(`CHANGELOG.md version ${next} already exists`);
  const body = unreleased[0].body;
  if (!/^\s*-/m.test(body)) throw new Error('add at least one changelog bullet under [Unreleased] before releasing');

  const first = sections[0];
  const preamble = text.slice(0, first?.start ?? text.length);
  const remaining = sections
    .filter((section) => section.version !== 'Unreleased')
    .map((section) => text.slice(section.start, section.end))
    .join('');
  return `${preamble}## [Unreleased]\n\n## [${next}]\n\n${body}\n\n${remaining}`;
}

function compareSemver(left, right) {
  const a = SEMVER.exec(left);
  const b = SEMVER.exec(right);
  if (!a || !b) return null;
  for (let index = 1; index <= 3; index += 1) {
    const difference = Number(a[index]) - Number(b[index]);
    if (difference !== 0) return difference;
  }
  return 0;
}

/** Return every ordering/status problem; an empty array is valid. */
export function validateChangelogOrder(content, { requireBodyFor = null } = {}) {
  const sections = parseChangelog(content);
  const problems = [];
  const unreleased = sections.filter((section) => section.version === 'Unreleased');
  if (unreleased.length !== 1 || sections[0]?.version !== 'Unreleased') {
    problems.push('CHANGELOG.md must have exactly one [Unreleased] section above all released versions');
  }
  const seen = new Set();
  let previous = null;
  for (const section of sections) {
    if (section.version === 'Unreleased') continue;
    if (!SEMVER.test(section.version)) {
      problems.push(`invalid released version heading: ${section.version}`);
      continue;
    }
    if (seen.has(section.version)) problems.push(`duplicate released version heading: ${section.version}`);
    seen.add(section.version);
    if (section.version === requireBodyFor && !section.body) problems.push(`empty changelog section: ${section.version}`);
    if (section.status !== null && section.status !== 'intentionally skipped') {
      problems.push(`unsupported status for ${section.version}: ${section.status}`);
    }
    if (previous) {
      const comparison = compareSemver(previous.version, section.version);
      if (comparison === null || comparison < 0) {
        problems.push(`released versions are not newest-first: ${previous.version} precedes ${section.version}`);
      }
    }
    previous = section;
  }
  return problems;
}
