#!/usr/bin/env node
// Build the Python desktop-control sidecar with PyInstaller when the
// packaged executable is missing, so `npm run dist:win` works on its own
// in CI and locally. Pass --force to rebuild unconditionally.
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const exe = path.join(root, 'backend', 'MuseMultiAccountDesktopService.exe');
if (fs.existsSync(exe) && !process.argv.includes('--force')) {
  console.log('Desktop-control sidecar already built, skipping.');
  process.exit(0);
}

const python = process.platform === 'win32' ? 'python' : 'python3';
function run(args) {
  const result = spawnSync(python, args, { cwd: root, stdio: 'inherit' });
  if (result.status !== 0) {
    console.error(`Failed: ${python} ${args.join(' ')}`);
    process.exit(result.status || 1);
  }
}

run(['-m', 'pip', 'install', '-r', 'requirements-build.txt']);
run([
  '-m', 'PyInstaller', '--noconfirm', '--clean', '--onefile',
  '--name', 'MuseMultiAccountDesktopService',
  '--distpath', 'backend',
  '--workpath', 'build/pyinstaller',
  '--specpath', 'build',
  '--collect-all', 'uiautomation',
  '--collect-all', 'comtypes',
  'service_main.py',
]);
if (!fs.existsSync(exe)) {
  console.error(`Sidecar executable was not produced: ${exe}`);
  process.exit(1);
}
console.log(`Built ${exe}`);
