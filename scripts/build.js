// Compiles src to dist as CommonJS, then copies the plain JavaScript files: the worker's entry and runtime are
// loaded by path in a worker thread, so they are shipped as written.
const { execFileSync } = require('child_process');
const { copyFileSync, mkdirSync, rmSync } = require('fs');
const { join } = require('path');

const root = join(__dirname, '..');
rmSync(join(root, 'dist'), { recursive: true, force: true });
execFileSync(process.execPath, [require.resolve('typescript/bin/tsc'), '-p', 'tsconfig.build.json'], { cwd: root, stdio: 'inherit' });
mkdirSync(join(root, 'dist'), { recursive: true });
for (const file of ['outgoing.js', 'worker.js', 'worker-runtime.js']) {
  copyFileSync(join(root, 'src', file), join(root, 'dist', file));
}
