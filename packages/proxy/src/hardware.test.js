// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Pau Aliagas <pau@xiboplayer.org>
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { detectGPUs, getHardwareConfig, getMemoryTuning, selectGPU } from './hardware.js';

const INTEL = '0x8086';
const NVIDIA = '0x10de';
const VIRTIO = '0x1af4';

let root;
let drmDir;

/** Lay out a card as the kernel does under /sys/class/drm. */
function addCard(number, vendor, { connector = 'HDMI-A-1', renderNode = true } = {}) {
  const device = path.join(root, 'devices', `gpu${number}`);
  fs.mkdirSync(device, { recursive: true });
  fs.writeFileSync(path.join(device, 'vendor'), `${vendor}\n`);
  fs.writeFileSync(path.join(device, 'device'), '0x1234\n');
  const names = [`card${number}`, ...(renderNode ? [`renderD${128 + number}`] : [])];
  for (const name of names) {
    fs.mkdirSync(path.join(drmDir, name));
    fs.symlinkSync(device, path.join(drmDir, name, 'device'));
  }
  if (connector) fs.mkdirSync(path.join(drmDir, `card${number}-${connector}`));
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'hardware-'));
  drmDir = path.join(root, 'drm');
  fs.mkdirSync(drmDir);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('detectGPUs', () => {
  it('finds a card, its render node and its display', () => {
    addCard(0, INTEL);
    expect(detectGPUs(drmDir)).toEqual([expect.objectContaining({
      name: 'intel', renderNode: '/dev/dri/renderD128', hasDisplay: true, isVirtual: false,
    })]);
  });

  it('leaves out a card without a render node', () => {
    addCard(0, INTEL, { renderNode: false });
    expect(detectGPUs(drmDir)).toEqual([]);
  });

  it.each([[VIRTIO, 'virtio'], ['0x1234', 'qemu'], ['0x15ad', 'vmware']])(
    'knows the GPU of a virtual machine (%s)', (vendor, name) => {
      addCard(0, vendor);
      expect(detectGPUs(drmDir)).toEqual([expect.objectContaining({ name, isVirtual: true, vaDriver: null })]);
    });

  it('takes an unknown vendor for a real GPU', () => {
    addCard(0, '0xabcd');
    expect(detectGPUs(drmDir)).toEqual([expect.objectContaining({ name: 'unknown', isVirtual: false })]);
  });
});

describe('selectGPU', () => {
  it('prefers the GPU with a display to a stronger one without', () => {
    addCard(0, NVIDIA, { connector: null });
    addCard(1, INTEL);
    expect(selectGPU(detectGPUs(drmDir)).name).toBe('intel');
  });

  it.each([[INTEL, 'intel'], ['0xabcd', 'unknown']])('prefers any real GPU (%s) to a virtual one', (vendor, name) => {
    addCard(0, VIRTIO);
    addCard(1, vendor);
    expect(selectGPU(detectGPUs(drmDir)).name).toBe(name);
  });
});

describe('getHardwareConfig', () => {
  it('uses the selected GPU for drawing and video', () => {
    addCard(0, INTEL);
    const { flags, env } = getHardwareConfig({ drmDir });
    expect(flags).toContain('--render-node-override=/dev/dri/renderD128');
    expect(flags).toContain('--enable-gpu-rasterization');
    expect(flags).not.toContain('--disable-gpu');
    expect(env).toEqual({ LIBVA_DRIVER_NAME: 'iHD' });
  });

  it('draws in software on a virtual GPU', () => {
    addCard(0, VIRTIO);
    const { flags } = getHardwareConfig({ drmDir });
    expect(flags).toEqual(expect.arrayContaining(['--disable-gpu', '--disable-gpu-compositing', '--disable-gpu-rasterization']));
    expect(flags.filter((f) => /render-node|enable-gpu|zero-copy|blocklist|Vaapi/.test(f))).toEqual([]);
  });

  it('uses a virtual GPU when the operator forces it', () => {
    vi.stubEnv('XIBOPLAYER_FORCE_GPU', '1');
    addCard(0, VIRTIO);
    const { flags } = getHardwareConfig({ drmDir });
    expect(flags).toContain('--render-node-override=/dev/dri/renderD128');
    expect(flags).not.toContain('--disable-gpu');
  });
});

describe('getMemoryTuning', () => {
  it.each([
    [1, 128, 1], [2, 192, 2], [4, 256, 2], [8, 512, 4], [16, 768, 4],
  ])('with %i GB gives the page %i MB and %i raster threads', (gb, maxOldSpaceMB, rasterThreads) => {
    vi.spyOn(os, 'totalmem').mockReturnValue(gb * 1024 ** 3);
    vi.spyOn(os, 'cpus').mockReturnValue(Array(8).fill({}));
    expect(getMemoryTuning()).toMatchObject({ maxOldSpaceMB, rasterThreads });
  });
});

it('can be loaded with require(), as the main process of Electron does', () => {
  const hardware = createRequire(import.meta.url)('@xiboplayer/proxy/hardware');
  expect(hardware.detectGPUs).toBeTypeOf('function');
});
