'use strict';

const path = require('node:path');
const { flipFuses, FuseVersion, FuseV1Options } = require('@electron/fuses');

/**
 * Electron Builder afterPack hook — hardens both Windows (.exe) and macOS (.app) binaries
 * by flipping Chromium/Electron security fuses at the binary level:
 *  - Disables ELECTRON_RUN_AS_NODE code injection
 *  - Disables NODE_OPTIONS injection
 *  - Disables --inspect / --inspect-brk remote debugging
 *  - Enforces OnlyLoadAppFromAsar (blocks loose tampered .js overrides)
 */
exports.default = async function applySecurityFuses(context) {
  const { electronPlatformName, appOutDir, packager } = context;
  const productFilename = packager.appInfo.productFilename;

  let binaryPath;
  if (electronPlatformName === 'darwin') {
    binaryPath = path.join(appOutDir, `${productFilename}.app`);
  } else if (electronPlatformName === 'win32') {
    binaryPath = path.join(appOutDir, `${productFilename}.exe`);
  } else {
    binaryPath = path.join(appOutDir, productFilename);
  }

  console.log(`[SecurityFuses] Hardening ${electronPlatformName} binary: ${binaryPath}`);
  await flipFuses(binaryPath, {
    version: FuseVersion.V1,
    resetAdHocDarwinSignature: electronPlatformName === 'darwin',
    [FuseV1Options.RunAsNode]: false,
    [FuseV1Options.EnableCookieEncryption]: true,
    [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
    [FuseV1Options.EnableNodeCliInspectArguments]: false,
    [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: false,
    [FuseV1Options.OnlyLoadAppFromAsar]: true,
  });
  console.log('[SecurityFuses] Applied successfully.');
};
