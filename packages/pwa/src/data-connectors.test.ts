// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DataConnectorManager } from '@xiboplayer/core';
import { DataConnectorScripts } from './data-connectors.js';

vi.mock('@xiboplayer/datasource', () => ({
  runConnectorScript: vi.fn(() => ({ stop: vi.fn() })),
  connectorRequest: vi.fn(async () => ({ status: 200, body: '' })),
}));
import { connectorRequest, runConnectorScript } from '@xiboplayer/datasource';

const SCRIPT = 'window.onInit = function () {}';
const MD5 = '0db7e5cd0f4a44e8b6b0c1cf6a62b2f4';

describe('DataConnectorScripts', () => {
  let manager: any, scripts: DataConnectorScripts, onDamaged: any, answers: Response[];
  const connector = { dataSetId: '3', js: 'dataSet_3.js', dataParams: 'a%3D1' };
  const started = () => (runConnectorScript as any).mock.calls.map(([options]: any) => options);
  const settle = () => new Promise(resolve => setTimeout(resolve, 5));

  beforeEach(async () => {
    vi.clearAllMocks();
    answers = [];
    vi.stubGlobal('fetch', vi.fn(async () => answers.shift() ?? new Response(SCRIPT)));
    onDamaged = vi.fn();
    manager = new DataConnectorManager();
    scripts = new DataConnectorScripts(manager, { md5: () => MD5, onDamaged });
    scripts.setFiles([{ type: 'static', id: 'dataSet_3.js', md5: MD5 }, { type: 'media', id: '3', md5: 'x' }]);
  });

  it('runs the script that the CMS sent, with parameters and tags', async () => {
    scripts.setTags(['floor|2', 'lobby']);
    manager.setConnectors([connector]);
    await settle();
    expect(fetch).toHaveBeenCalledWith('/player/api/v2/dependencies/dataSet_3.js', { headers: { 'X-Store-MD5': MD5 } });
    expect(started()).toEqual([expect.objectContaining({
      script: SCRIPT, dataSetId: '3', params: 'a%3D1', tags: { floor: '2', lobby: '' },
    })]);

    const { host } = started()[0];
    host.setData('3', '[1]');
    expect(manager.getData('3')).toBe('[1]');
    await host.request({ url: 'https://x.example' });
    expect(connectorRequest).toHaveBeenCalledWith({ url: 'https://x.example' }, { script: 'dataSet_3.js' });
  });

  it('does not run a damaged script, and asks for it again', async () => {
    scripts.setFiles([{ id: 'dataSet_3.js', md5: 'another' }]);
    manager.setConnectors([connector]);
    await settle();
    expect(started()).toEqual([]);
    expect(onDamaged).toHaveBeenCalledWith('dataSet_3.js');
  });

  it('runs the script it has while the CMS cannot send the new one', async () => {
    scripts.setFiles([{ id: 'dataSet_3.js', md5: 'another' }]);
    answers = [new Response(SCRIPT, { headers: { 'X-Stale-Cache': '5min' } })];
    manager.setConnectors([connector]);
    await settle();
    expect(started()).toHaveLength(1);
    expect(onDamaged).not.toHaveBeenCalled();
  });

  it('starts when the script arrives, and again when it changes', async () => {
    answers = [new Response('', { status: 404 })];
    manager.setConnectors([connector]);
    await settle();
    expect(started()).toEqual([]);

    scripts.fileReady('dataSet_3.js');
    scripts.fileReady('bundle.min.js');
    await settle();
    expect(started()).toHaveLength(1);
    const first = (runConnectorScript as any).mock.results[0].value;
    scripts.fileReady('dataSet_3.js');
    await settle();
    expect(started()).toHaveLength(2);
    expect(first.stop).toHaveBeenCalled();
  });

  it('does not start a script that ended while it was being read', async () => {
    manager.setConnectors([connector]);
    manager.setConnectors([]);
    await settle();
    expect(started()).toEqual([]);
  });
});
