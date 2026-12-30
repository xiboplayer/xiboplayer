// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
import { afterEach, describe, expect, it, vi } from 'vitest';
import { connectorBridge, decodeParams, runConnectorScript } from './connector-frame.js';

/**
 * jsdom does not run scripts in frames. So the page of the frame is played by
 * hand: the bridge gets a window of its own, and the messages both sides send
 * are carried over.
 */
function connect(options) {
  const parent = document.createElement('div');
  document.body.append(parent);
  const running = runConnectorScript({ parent, ...options });
  const frame = parent.querySelector('iframe');

  const listeners = {};
  const inner = {
    URLSearchParams,
    console: { log: vi.fn() },
    addEventListener: (type, listener) => { listeners[type] = listener; },
    parent: { postMessage: (data) => fromFrame(data) },
    document: {
      createElement: () => ({}),
      // An inline script runs when it is added, in the global scope
      head: { appendChild: (script) => new Function('window', `with (window) { ${script.textContent} }`)(inner) },
    },
  };
  const fromFrame = (data, source = frame.contentWindow) =>
    window.dispatchEvent(new MessageEvent('message', { data: structuredClone(data), source }));

  vi.spyOn(frame.contentWindow, 'postMessage').mockImplementation((data) => {
    listeners.message({ data: structuredClone(data), source: inner.parent });
  });
  connectorBridge(inner);
  frame.dispatchEvent(new Event('load'));
  return { running, frame, inner, listeners, fromFrame, parent };
}

describe('decodeParams', () => {
  it('undoes the encoding of the CMS once', () => {
    expect(decodeParams('room%3DMain%2520hall%26q%3Da%252Bb')).toBe('room=Main%20hall&q=a%2Bb');
    expect(decodeParams('text%3Da+b')).toBe('text=a b');
  });

  it('takes anything else as it is', () => {
    expect(decodeParams('50%')).toBe('50%');
    expect(decodeParams(undefined)).toBe('');
  });
});

describe('a data connector script', () => {
  const host = () => ({
    setData: vi.fn(), notify: vi.fn(), setCriteria: vi.fn(), log: vi.fn(),
    request: vi.fn(async () => ({ status: 200, body: '{"rooms":[]}' })),
  });

  afterEach(() => {
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('runs in a frame that cannot reach the player', () => {
    const { frame } = connect({ script: '', dataSetId: '3', params: '', host: host() });
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
    expect(frame.hidden).toBe(true);
  });

  it('starts with the data set, the parameters and the tags of the display', () => {
    const { inner } = connect({
      script: 'window.onInit = function () { window.seen = [dataSetId, room, displayTags.floor]; };',
      dataSetId: '3', params: 'room%3DMain%2520hall', tags: { floor: '2' }, host: host(),
    });
    expect(inner.seen).toEqual(['3', 'Main hall', '2']);
  });

  it('hands over data and says when it changed', () => {
    const h = host();
    const { inner } = connect({
      script: `window.onInit = function () {
        xiboDC.setData(dataSetId, '[1]', { done: function (ok) { window.saved = ok; } });
        xiboDC.notifyHost(dataSetId);
        xiboDC.setCriteria('queue', '5', 60);
      };`,
      dataSetId: '3', params: '', host: h,
    });
    expect(h.setData).toHaveBeenCalledWith('3', '[1]');
    expect(inner.saved).toBe(true);
    expect(h.notify).toHaveBeenCalledWith('3');
    expect(h.setCriteria).toHaveBeenCalledWith('queue', '5', 60);
  });

  it('learns that its data was refused', () => {
    const h = host();
    h.setData.mockImplementation(() => { throw new Error('Data too large'); });
    const { inner } = connect({
      script: `xiboDC.setData('3', 'x', { done: function () { window.saved = true; },
        error: function (status, text) { window.failed = text; } });`,
      dataSetId: '3', params: '', host: h,
    });
    expect(inner.saved).toBeUndefined();
    expect(inner.failed).toBe('Data too large');
  });

  it('makes requests through the player', async () => {
    const h = host();
    const { inner } = connect({
      script: `xiboDC.makeRequest('https://api.example.com/rooms', {
        type: 'POST', headers: [{ key: 'X-Key', value: 'k' }], data: { floor: 2 },
        done: function (status, data) { window.answer = [status, JSON.parse(data)]; } });`,
      dataSetId: '3', params: '', host: h,
    });
    expect(h.request).toHaveBeenCalledWith({
      url: 'https://api.example.com/rooms', type: 'POST', headers: [{ key: 'X-Key', value: 'k' }], data: { floor: 2 },
    });
    await vi.waitFor(() => expect(inner.answer).toEqual([200, { rooms: [] }]));
  });

  it('learns that a request failed', async () => {
    for (const [answer, expected] of [
      [async () => ({ status: 404, body: 'no such room' }), [404, 'no such room']],
      [async () => { throw new Error('no network'); }, [0, 'no network']],
    ]) {
      const h = host();
      h.request.mockImplementation(answer);
      const { inner } = connect({
        script: `xiboDC.makeRequest('https://x.example', {
          done: function () { window.answer = 'done'; },
          error: function (status, text) { window.answer = [status, text]; } });`,
        dataSetId: '3', params: '', host: h,
      });
      await vi.waitFor(() => expect(inner.answer).toEqual(expected));
    }
  });

  it('reports its errors and its log', () => {
    const h = host();
    const { inner, listeners } = connect({ script: '', dataSetId: '3', params: '', host: h });
    inner.console.log('rooms:', 5);
    listeners.error({ message: 'x is not defined', lineno: 7 });
    listeners.unhandledrejection({ reason: new Error('no answer') });
    expect(h.log.mock.calls).toEqual([
      ['info', 'rooms: 5'], ['error', 'x is not defined (line 7)'], ['error', 'Error: no answer'],
    ]);
  });

  it('is not confused with other pages', () => {
    const h = host();
    const { fromFrame } = connect({ script: '', dataSetId: '3', params: '', host: h });
    fromFrame({ xiboDC: 'set', dataKey: '3', data: 'forged' }, window);
    expect(h.setData).not.toHaveBeenCalled();
  });

  it('is gone after it is stopped', () => {
    const h = host();
    const { running, frame, parent, fromFrame } = connect({ script: '', dataSetId: '3', params: '', host: h });
    const source = frame.contentWindow;
    running.stop();
    expect(parent.querySelector('iframe')).toBeNull();
    fromFrame({ xiboDC: 'set', dataKey: '3', data: 'late' }, source);
    expect(h.setData).not.toHaveBeenCalled();
  });
});
