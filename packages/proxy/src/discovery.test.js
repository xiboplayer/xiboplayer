// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
import { describe, it, expect, afterEach } from 'vitest';
import { Bonjour } from 'bonjour-service';
import { registerLogSink } from '@xiboplayer/utils';
import { getLanIp, advertiseSyncService, discoverSyncLead } from './discovery.js';

const CMS = 'https://cms.example.com';

describe('getLanIp', () => {
  it('should return a non-empty IPv4 string', () => {
    const ip = getLanIp();
    expect(ip).toBeTruthy();
    expect(ip).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
  });

  it('should not return a loopback address', () => {
    const ip = getLanIp();
    expect(ip).not.toBe('127.0.0.1');
  });
});

describe('advertiseSyncService + discoverSyncLead', () => {
  it('should advertise and discover a sync service by syncGroupId', async () => {
    const ad = advertiseSyncService({ port: 19590, syncGroupId: '99', displayId: 'test-lead', cmsUrl: CMS });

    try {
      const result = await discoverSyncLead({ syncGroupId: '99', cmsUrl: CMS, timeout: 5000 });
      expect(result).toBeTruthy();
      expect(result.port).toBe(19590);
      expect(result.host).toBeTruthy();
    } finally {
      ad.stop();
    }
  });

  it('should filter by syncGroupId — wrong group returns null', async () => {
    const ad = advertiseSyncService({ port: 19591, syncGroupId: '100', displayId: 'test-lead-2', cmsUrl: CMS });

    try {
      const result = await discoverSyncLead({ syncGroupId: '999', cmsUrl: CMS, timeout: 2000 });
      expect(result).toBeNull();
    } finally {
      ad.stop();
    }
  });

  it('should return null on timeout when no service is advertised', async () => {
    const result = await discoverSyncLead({ syncGroupId: '777', cmsUrl: CMS, timeout: 1000 });
    expect(result).toBeNull();
  });

  it('should stop advertising when stop() is called', async () => {
    const ad = advertiseSyncService({ port: 19592, syncGroupId: '101', displayId: 'test-lead-3', cmsUrl: CMS });
    ad.stop();

    // Give mDNS time to process the de-advertisement
    await new Promise((r) => setTimeout(r, 500));

    const result = await discoverSyncLead({ syncGroupId: '101', cmsUrl: CMS, timeout: 2000 });
    expect(result).toBeNull();
  });
});

describe('two walls with the same group number on one network', () => {
  const running = [];
  const lead = (port, syncGroupId, cmsUrl) => running.push(
    advertiseSyncService({ port, syncGroupId, displayId: `lead-${port}`, cmsUrl }));
  /** A lead whose program does not say of which CMS it is */
  const oldLead = (port, syncGroupId) => {
    const bonjour = new Bonjour();
    bonjour.publish({ name: `xibo-sync-${syncGroupId}`, type: 'xibo-sync', port, txt: { syncGroupId, displayId: 'old' } });
    running.push({ stop: () => bonjour.destroy() });
  };
  /** What everybody on the network can read, once `count` leads of the group have answered */
  const announced = (syncGroupId, count) => new Promise((resolve, reject) => {
    const bonjour = new Bonjour();
    const found = [];
    const timer = setTimeout(() => { bonjour.destroy(); reject(new Error(`${found.length} of ${count} leads`)); }, 4000);
    bonjour.find({ type: 'xibo-sync' }, (service) => {
      if (service.txt?.syncGroupId !== syncGroupId) return;
      found.push(service);
      if (found.length < count) return;
      clearTimeout(timer);
      bonjour.destroy();
      resolve(found);
    });
  });
  afterEach(() => { for (const ad of running.splice(0)) ad.stop(); });

  it('each screen finds the lead of its own CMS', async () => {
    lead(19601, '201', 'https://one.example.com');
    await announced('201', 1);
    lead(19602, '201', 'https://two.example.com');
    const find = (cmsUrl) => discoverSyncLead({ syncGroupId: '201', cmsUrl, timeout: 3000 });
    expect(await find('https://two.example.com')).toMatchObject({ port: 19602 });
    expect(await find('https://one.example.com')).toMatchObject({ port: 19601 });
  });

  it('a screen whose lead is away joins no other', async () => {
    lead(19603, '202', 'https://one.example.com');
    expect(await discoverSyncLead({ syncGroupId: '202', cmsUrl: 'https://two.example.com', timeout: 2000 })).toBeNull();
    expect(await discoverSyncLead({ syncGroupId: '202', timeout: 2000 })).toBeNull();
  });

  it('two CMSs in folders of one server are two', async () => {
    lead(19604, '203', 'https://example.com/one');
    expect(await discoverSyncLead({ syncGroupId: '203', cmsUrl: 'https://example.com/two', timeout: 2000 })).toBeNull();
  });

  it.each([
    ['204', 'http://CMS.example.com/'],
    ['205', 'https://cms.example.com:443'],
  ])('one CMS written in two ways is one (group %s, %s)', async (group, cmsUrl) => {
    lead(19605, group, CMS);
    expect(await discoverSyncLead({ syncGroupId: group, cmsUrl, timeout: 3000 })).toMatchObject({ port: 19605 });
  });

  it('a lead that does not name its CMS is joined when no other answers, and the log says so', async () => {
    const log = [];
    registerLogSink((entry) => log.push(entry));
    oldLead(19606, '206');
    lead(19610, '206', 'https://two.example.com');
    await announced('206', 2);
    expect(await discoverSyncLead({ syncGroupId: '206', cmsUrl: CMS, timeout: 2000 })).toMatchObject({ port: 19606 });
    const warnings = log.filter((e) => e.level === 'warning').map((e) => e.args.join(' ')).join('\n');
    expect(warnings).toMatch(/group 206: not joined, lead of another CMS/);
    expect(warnings).toMatch(/group 206: joining .*older version/);
  });

  it('a lead that does not name its CMS does not hide the right one', async () => {
    oldLead(19607, '207');
    await announced('207', 1);
    lead(19608, '207', CMS);
    expect(await discoverSyncLead({ syncGroupId: '207', cmsUrl: CMS, timeout: 3000 })).toMatchObject({ port: 19608 });
  });

  it('screens of an older version still find a lead, which does not tell its CMS in clear', async () => {
    lead(19609, '208', CMS);
    const [{ txt, name }] = await announced('208', 1);
    expect(txt).toMatchObject({ syncGroupId: '208', displayId: 'lead-19609' });
    expect(JSON.stringify([txt, name])).not.toContain('example');
  });
});
