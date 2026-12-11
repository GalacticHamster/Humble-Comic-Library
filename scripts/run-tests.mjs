import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const directory = fileURLToPath(new URL('../tests/', import.meta.url));
const files = readdirSync(directory, { recursive: true }).filter(file => /(?:^|[.\\/])test\.[cm]?js$/u.test(file))
  .sort().map(file => join('tests', file));
if (!files.length) throw Error('No test files found.');
const result = spawnSync(process.execPath, ['--test', ...process.argv.slice(2), ...files], { stdio: 'inherit' });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
