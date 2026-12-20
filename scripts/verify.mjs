import { execFileSync } from 'node:child_process';

const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const steps = [
  ['static checks, versions, bundle and capabilities', ['run', 'check']],
  ['build, bundle, capabilities, tool coverage, docs and unit tests', ['run', 'test']],
  ['live E2E headless', ['run', 'test:live:headless']],
];

for (const [name, args] of steps) {
  console.log(`\n== ${name} ==`);
  try {
    execFileSync(npm, args, { stdio: 'inherit', env: process.env });
  } catch (error) {
    console.error(`\nVERIFY FAILED at: ${name}`);
    if (error?.status) process.exit(error.status);
    process.exit(1);
  }
}

console.log('\nVERIFY PASS: checks, tests, tool coverage/docs, and live E2E are green.');