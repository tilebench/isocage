// Fails when a production dependency has a licence outside the allow-list (SPDX ids, read from node_modules).
const { readFileSync, existsSync } = require('fs');
const { join } = require('path');

const ALLOWED = new Set(['MIT', 'ISC', 'BSD-2-Clause', 'BSD-3-Clause', 'Apache-2.0', '0BSD']);
const root = join(__dirname, '..');
const seen = new Set();
const bad = [];

function visit(name, from) {
  let dir = from;
  let found;
  while (!found) {
    const candidate = join(dir, 'node_modules', name, 'package.json');
    if (existsSync(candidate)) found = candidate;
    else if (dir === join(dir, '..')) return;
    else dir = join(dir, '..');
  }
  const pkg = JSON.parse(readFileSync(found, 'utf8'));
  if (seen.has(found)) return;
  seen.add(found);
  const licence = typeof pkg.license === 'string' ? pkg.license : pkg.license?.type;
  const parts = String(licence).replace(/[()]/g, '').split(/ OR /);
  if (!parts.some((part) => ALLOWED.has(part.trim()))) bad.push(`${pkg.name}@${pkg.version}: ${licence}`);
  for (const dep of Object.keys(pkg.dependencies ?? {})) visit(dep, join(found, '..'));
}

const own = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
for (const dep of Object.keys(own.dependencies ?? {})) visit(dep, root);
if (bad.length) {
  console.error(`Licences outside the allow-list:\n${bad.join('\n')}`);
  process.exit(1);
}
console.log(`${seen.size} production packages, all on the allow-list: ${[...ALLOWED].join(', ')}`);
