'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');

// Keep the pristine Electron executable: editing its resources with
// electron-builder caused Chromium audio capture to fail on the target PC.
// Re-apply only the application icon as a separate, isolated step.
exports.default = async function restorePristineElectron(context) {
  const source = path.resolve(__dirname, '..', 'node_modules', 'electron', 'dist', 'electron.exe');
  const destination = path.join(context.appOutDir, 'Softphone.exe');
  const icon = path.resolve(__dirname, '..', 'build', 'icon.ico');

  await fs.copyFile(source, destination);
  console.log('Restored pristine Electron executable:', destination);

  const rceditModule = await import('rcedit');
  const rcedit = rceditModule.rcedit || rceditModule.default;
  if (typeof rcedit !== 'function') {
    throw new Error('Could not load rcedit API');
  }
  await rcedit(destination, { icon });
  console.log('Applied Softphone application icon:', icon);
};
