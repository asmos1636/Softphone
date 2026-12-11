'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');

// Keep the pristine Electron executable. Editing its Windows resources can
// prevent Chromium audio capture from initializing on affected systems.
exports.default = async function restorePristineElectron(context) {
  const source = path.resolve(__dirname, '..', 'node_modules', 'electron', 'dist', 'electron.exe');
  const destination = path.join(context.appOutDir, 'Softphone.exe');
  await fs.copyFile(source, destination);
  console.log('Restored pristine Electron executable:', destination);
};
