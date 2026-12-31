// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * @xiboplayer/proxy/hardware — Shared GPU detection and memory tuning
 *
 * Used by both Electron (import directly) and Chromium (via CLI bridge).
 * Reads /sys/class/drm to detect GPUs, selects the best one, and
 * provides adaptive memory tuning based on available RAM.
 */

import fs from 'fs';
import path from 'path';
import os from 'os';

export const GPU_VENDORS = {
  '0x10de': { name: 'nvidia', label: 'NVIDIA', rank: 3, vaDriver: 'nvidia', isVirtual: false },
  '0x1002': { name: 'amd', label: 'AMD', rank: 2, vaDriver: 'radeonsi', isVirtual: false },
  '0x8086': { name: 'intel', label: 'Intel', rank: 1, vaDriver: 'iHD', isVirtual: false },
  // The GPUs of virtual machines have a render node, but drawing with it fails
  // (EACCES on DRM_IOCTL_MODE_CREATE_DUMB) and the browser restarts its GPU
  // process forever. Any real GPU wins; alone, they draw in software.
  '0x1af4': { name: 'virtio', label: 'virtio-GPU', rank: -1, vaDriver: null, isVirtual: true },
  '0x1234': { name: 'qemu', label: 'QEMU VGA', rank: -1, vaDriver: null, isVirtual: true },
  '0x15ad': { name: 'vmware', label: 'VMware SVGA', rank: -1, vaDriver: null, isVirtual: true },
};

/**
 * Detect all GPUs via /sys/class/drm.
 * @param {string} [drmDir] - where the kernel lists the cards
 * @returns {Array<{card: string, vendor: string, device: string, driver: string, renderNode: string, hasDisplay: boolean, name: string, label: string, rank: number, vaDriver: string|null, isVirtual: boolean}>}
 */
export function detectGPUs(drmDir = '/sys/class/drm') {
  const gpus = [];
  try {
    const drmEntries = fs.readdirSync(drmDir);
    const cards = drmEntries.filter(d => /^card\d+$/.test(d));
    for (const card of cards) {
      const devPath = `${drmDir}/${card}/device`;
      let vendor, device, driver;
      try {
        vendor = fs.readFileSync(`${devPath}/vendor`, 'utf8').trim();
        device = fs.readFileSync(`${devPath}/device`, 'utf8').trim();
      } catch (_) { continue; }
      try {
        driver = path.basename(fs.readlinkSync(`${devPath}/driver`));
      } catch (_) { driver = 'unknown'; }

      const cardRealPath = fs.realpathSync(devPath);
      let renderNode = null;
      for (const rn of drmEntries.filter(d => d.startsWith('renderD'))) {
        try {
          if (fs.realpathSync(`${drmDir}/${rn}/device`) === cardRealPath) {
            renderNode = `/dev/dri/${rn}`;
            break;
          }
        } catch (_) {}
      }
      if (!renderNode) continue;

      const hasDisplay = drmEntries.some(d =>
        d.startsWith(`${card}-`) && /-(DP|HDMI|eDP|VGA|DVI|DSI|LVDS)/.test(d)
      );

      const info = GPU_VENDORS[vendor] || { name: 'unknown', label: vendor, rank: 0, vaDriver: null, isVirtual: false };
      gpus.push({ card, vendor, device, driver, renderNode, hasDisplay, ...info });
    }
  } catch (_) {}
  return gpus;
}

/**
 * Select the best GPU from detected list.
 * On hybrid systems, prefers the GPU with display connectors.
 * @param {Array} gpus - From detectGPUs()
 * @param {string} [preference='auto'] - 'auto', 'nvidia', 'intel', 'amd', or '/dev/dri/renderDNNN'
 */
export function selectGPU(gpus, preference) {
  if (!preference || preference === 'auto') {
    const displayGPUs = gpus.filter(g => g.hasDisplay);
    const renderOnly = gpus.filter(g => !g.hasDisplay);
    if (displayGPUs.length > 0 && renderOnly.length > 0) {
      return [...displayGPUs].sort((a, b) => b.rank - a.rank)[0];
    }
    return [...gpus].sort((a, b) => b.rank - a.rank)[0] || null;
  }
  if (preference.startsWith('/dev/dri/')) {
    return gpus.find(g => g.renderNode === preference) || null;
  }
  return gpus.find(g => g.name === preference.toLowerCase()) || null;
}

/**
 * True when the browser has to draw in software on this GPU.
 * XIBOPLAYER_FORCE_GPU=1 is for a virtual GPU that does work (virgl).
 * @param {object|null} gpu - From selectGPU()
 */
export function needsSoftwareRendering(gpu) {
  return Boolean(gpu?.isVirtual) && process.env.XIBOPLAYER_FORCE_GPU !== '1';
}

/**
 * Adaptive memory tuning — scale V8 heap and raster threads to hardware.
 * @returns {{totalRAM_GB: number, cpuCount: number, maxOldSpaceMB: number, rasterThreads: number}}
 */
export function getMemoryTuning() {
  const totalRAM_GB = Math.round(os.totalmem() / (1024 ** 3));
  const cpuCount = os.cpus().length;
  let maxOldSpaceMB, rasterThreads;

  if (totalRAM_GB <= 1) {
    maxOldSpaceMB = 128; rasterThreads = 1;
  } else if (totalRAM_GB <= 2) {
    maxOldSpaceMB = 192; rasterThreads = 2;
  } else if (totalRAM_GB <= 4) {
    maxOldSpaceMB = 256; rasterThreads = Math.min(cpuCount, 2);
  } else if (totalRAM_GB <= 8) {
    maxOldSpaceMB = 512; rasterThreads = Math.min(cpuCount, 4);
  } else {
    maxOldSpaceMB = 768; rasterThreads = Math.min(cpuCount, 4);
  }

  return { totalRAM_GB, cpuCount, maxOldSpaceMB, rasterThreads };
}

/**
 * Generate Chromium/Electron GPU and memory flags.
 * This is the single source of truth — both Electron and Chromium should use this.
 *
 * @param {object} [options]
 * @param {string} [options.gpuPreference='auto'] - GPU selection preference
 * @param {string} [options.drmDir] - see detectGPUs()
 * @returns {{gpu: object|null, software: boolean, memory: object, flags: string[], env: object}}
 */
export function getHardwareConfig(options = {}) {
  const gpus = detectGPUs(options.drmDir);
  const gpu = gpus.length > 0 ? selectGPU(gpus, options.gpuPreference) : null;
  const memory = getMemoryTuning();

  const software = needsSoftwareRendering(gpu);

  const flags = [
    ...(software
      ? ['--disable-gpu', '--disable-gpu-compositing', '--disable-gpu-rasterization']
      : [
          '--ignore-gpu-blocklist',
          '--enable-gpu-rasterization',
          '--enable-zero-copy',
          '--enable-features=CanvasOopRasterization,VaapiVideoDecoder,VaapiVideoEncoder',
        ]),
    `--num-raster-threads=${memory.rasterThreads}`,
    `--js-flags=--max-old-space-size=${memory.maxOldSpaceMB}`,
    '--default-tile-width=512',
    '--default-tile-height=512',
    '--renderer-process-limit=1',
    '--gpu-rasterization-msaa-sample-count=0',
    '--disable-gpu-watchdog',
    '--disable-background-timer-throttling',
  ];

  const env = {};

  if (gpu && !software) {
    flags.push(`--render-node-override=${gpu.renderNode}`);
    if (gpu.vaDriver) {
      env.LIBVA_DRIVER_NAME = gpu.vaDriver;
    }
  }

  return {
    gpus,
    gpu,
    software,
    memory,
    flags,
    env,
  };
}
