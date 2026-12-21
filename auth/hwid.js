'use strict';

const os = require('os');
const crypto = require('crypto');
const { execSync } = require('child_process');

let cachedHwid = null;

function getHwid() {
  if (cachedHwid) return cachedHwid;

  let rawId = '';
  const platform = process.platform;

  try {
    if (platform === 'win32') {
      // 1. Try Windows MachineGuid from registry
      try {
        const stdout = execSync('reg query "HKLM\\SOFTWARE\\Microsoft\\Cryptography" /v MachineGuid', {
          encoding: 'utf8',
          timeout: 3000,
          stdio: ['ignore', 'pipe', 'ignore']
        });
        const match = stdout.match(/MachineGuid\s+REG_SZ\s+(\S+)/i);
        if (match && match[1]) {
          rawId = match[1].trim();
        }
      } catch {}

      // 2. Fallback to wmic csproduct get uuid
      if (!rawId) {
        try {
          const stdout = execSync('wmic csproduct get uuid', {
            encoding: 'utf8',
            timeout: 3000,
            stdio: ['ignore', 'pipe', 'ignore']
          });
          const lines = stdout.trim().split(/\r?\n/).map(s => s.trim()).filter(Boolean);
          if (lines.length > 1) {
            rawId = lines[1];
          }
        } catch {}
      }
    } else if (platform === 'darwin') {
      // macOS: IOPlatformUUID
      try {
        const stdout = execSync('ioreg -rd1 -c IOPlatformExpertDevice', {
          encoding: 'utf8',
          timeout: 3000,
          stdio: ['ignore', 'pipe', 'ignore']
        });
        const match = stdout.match(/"IOPlatformUUID"\s*=\s*"([^"]+)"/i);
        if (match && match[1]) {
          rawId = match[1].trim();
        }
      } catch {}
    } else {
      // Linux: /etc/machine-id
      try {
        const fs = require('fs');
        if (fs.existsSync('/etc/machine-id')) {
          rawId = fs.readFileSync('/etc/machine-id', 'utf8').trim();
        }
      } catch {}
    }
  } catch {}

  // Fallback / Entropy combination with CPU + Network MAC + Hostname
  const network = os.networkInterfaces();
  const macs = [];
  for (const name of Object.keys(network)) {
    for (const net of network[name] || []) {
      if (!net.internal && net.mac && net.mac !== '00:00:00:00:00:00') {
        macs.push(net.mac);
      }
    }
  }

  const cpus = os.cpus();
  const cpuModel = cpus.length > 0 ? cpus[0].model : 'unknown-cpu';
  const seed = `${platform}:${rawId || 'no-guid'}:${macs.sort().join(',')}:${cpuModel}:${os.hostname()}`;
  const hash = crypto.createHash('sha256').update(seed).digest('hex').toUpperCase();

  // Format as clean tactical HWID: SNIPE-HWID-XXXX-XXXX-XXXX-XXXX
  const chunks = [
    hash.substring(0, 4),
    hash.substring(4, 8),
    hash.substring(8, 12),
    hash.substring(12, 16)
  ];

  cachedHwid = `SNIPE-HWID-${chunks.join('-')}`;
  return cachedHwid;
}

module.exports = { getHwid };
