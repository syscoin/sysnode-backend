const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');

const entry = require('../package-lock.json').packages['node_modules/@sidhujag/sysweb3-sentry'];
const tarball = resolve(process.argv[2], `sidhujag-sysweb3-sentry-${entry.version}.tgz`);
const integrity = `sha512-${createHash('sha512').update(readFileSync(tarball)).digest('base64')}`;
if (integrity !== entry.integrity) {
  throw new Error('Reviewed Sentry SDK artifact differs from the committed lockfile');
}
execFileSync('npm', ['cache', 'add', tarball], { stdio: 'inherit' });
