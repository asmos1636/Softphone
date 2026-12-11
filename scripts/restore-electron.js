'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');

// electron-builder edits the Windows Electron stub. On this system that
// edited executable cannot initialize Chromium audio capture. Restore the
// pristine Electron binary after packaging, while keeping the app bundle
// and its Softphone.exe filename unchanged.
exports.default = async function restorePristineElectron(context) {
  const source = path.resolve(__dirname, '..', 'node_modules', 'electron', 'dist', 'electron.exe');
  const destination = path.join(context.appOutDir, 'Softphone.exe');
  await fs.copyFile(source, destination);
  console.log('Restored pristine Electron executable:', destination);
};
