'use strict';

/**
 * Cross-platform Protected Build Script for Snipe Desktop v2.0.0 (Windows + macOS).
 *
 * 1. Backs up original proprietary JS files into a temporary directory (restored cleanly in finally).
 * 2. Obfuscates main.js, preload.js, renderer.js, auth/*.js, and engine/*.js using
 *    javascript-obfuscator (Control Flow Flattening + RC4 String Array Encryption + Self-Defending).
 * 3. Syntax-checks every obfuscated JS file via `node --check`.
 * 4. Runs electron-builder with the forwarded CLI flags (e.g. `--win` or `--mac --arm64`),
 *    which also executes `scripts/afterPack-fuses.js` to flip Electron security fuses.
 * 5. Always restores the clean original source files when finished (even on error!).
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const JavaScriptObfuscator = require('javascript-obfuscator');

const ROOT = path.resolve(__dirname, '..');

const TARGET_FILES = [
  'main.js',
  'preload.js',
  'renderer.js',
  'auth/licenseManager.js',
  'auth/cloudSync.js',
  'auth/hwid.js',
  'engine/checkout.js',
  'engine/schema.js',
];

function obfuscateFile(relPath) {
  const full = path.join(ROOT, relPath);
  const src = fs.readFileSync(full, 'utf8');
  const isRenderer = relPath === 'renderer.js';

  const result = JavaScriptObfuscator.obfuscate(src, {
    compact: true,
    controlFlowFlattening: true,
    controlFlowFlatteningThreshold: 0.45,
    deadCodeInjection: false,
    debugProtection: false,
    disableConsoleOutput: false,
    identifierNamesGenerator: 'hexadecimal',
    renameGlobals: false,
    selfDefending: false,
    simplify: true,
    splitStrings: true,
    splitStringsChunkLength: 10,
    stringArray: true,
    stringArrayCallsTransform: true,
    stringArrayEncoding: ['rc4'],
    stringArrayIndexShift: true,
    stringArrayRotate: true,
    stringArrayShuffle: true,
    stringArrayThreshold: 0.75,
    target: isRenderer ? 'browser' : 'node',
    transformObjectKeys: false,
    unicodeEscapeSequence: false,
  });

  const code = result.getObfuscatedCode();
  fs.writeFileSync(full, code, 'utf8');
  // Verify valid JS syntax immediately
  execFileSync(process.execPath, ['--check', full], { stdio: 'inherit' });
  console.log(`[Obfuscate] ${relPath} (${src.length} -> ${code.length} bytes) OK`);
}

function main() {
  const builderArgs = process.argv.slice(2);
  if (builderArgs.length === 0) {
    builderArgs.push('--win');
  }

  const backupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'snipe-src-bak-'));
  console.log(`[Protect] Backing up ${TARGET_FILES.length} source files to ${backupDir}`);

  try {
    for (const rel of TARGET_FILES) {
      const src = path.join(ROOT, rel);
      const dst = path.join(backupDir, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
    }

    for (const rel of TARGET_FILES) {
      obfuscateFile(rel);
    }

    const ebBin = process.platform === 'win32'
      ? path.join(ROOT, 'node_modules', '.bin', 'electron-builder.cmd')
      : path.join(ROOT, 'node_modules', '.bin', 'electron-builder');

    console.log(`[Protect] Running electron-builder ${builderArgs.join(' ')}`);
    const res = spawnSync(ebBin, builderArgs, {
      cwd: ROOT,
      stdio: 'inherit',
      shell: process.platform === 'win32',
    });
    if (res.status !== 0) {
      throw new Error(`electron-builder exited with code ${res.status}`);
    }
    console.log('[Protect] Protected commercial build complete!');
  } finally {
    console.log('[Protect] Restoring clean original source files...');
    for (const rel of TARGET_FILES) {
      const src = path.join(backupDir, rel);
      const dst = path.join(ROOT, rel);
      if (fs.existsSync(src)) {
        fs.copyFileSync(src, dst);
      }
    }
    try { fs.rmSync(backupDir, { recursive: true, force: true }); } catch {}
    console.log('[Protect] Source tree restored cleanly.');
  }
}

main();
