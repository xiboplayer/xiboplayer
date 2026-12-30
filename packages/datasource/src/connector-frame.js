// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * Runs the script of a CMS data connector.
 *
 * The script runs in a hidden frame that belongs to no site: it cannot read
 * the player, its storage or its local server. It only has window.xiboDC, the
 * interface that the CMS documents for data connectors, whose calls travel as
 * messages to the player.
 */

/** Decode the parameters of an event: the CMS sends the query string URL-encoded */
export function decodeParams(params) {
  const text = params || '';
  try {
    return decodeURIComponent(text.replace(/\+/g, ' '));
  } catch {
    return text;
  }
}

/**
 * The code of the frame. It is sent as text, so it can use nothing from outside.
 * @param {Window} window
 */
export function connectorBridge(window) {
  const waiting = new Map(); // id → callbacks of a call that gets an answer
  let lastId = 0;

  const send = (action, fields) => window.parent.postMessage({ xiboDC: action, ...fields }, '*');
  const call = (action, fields, { done, error } = {}) => {
    lastId += 1;
    waiting.set(lastId, { done, error });
    send(action, { id: lastId, ...fields });
  };

  window.xiboDC = {
    initialise(dataSetId, params) {
      window.dataSetId = dataSetId;
      new window.URLSearchParams(params).forEach((value, name) => { window[name] = value; });
      if (typeof window.onInit === 'function') window.onInit();
    },
    setDisplayTags(tags) { window.displayTags = tags; },
    setData(dataKey, data, { done, error } = {}) {
      call('set', { dataKey, data }, { done: () => done?.(true), error });
    },
    notifyHost(dataKey) { send('notify', { dataKey }); },
    makeRequest(url, { type, headers, data, done, error } = {}) {
      call('request', { url, type, headers, data }, { done, error });
    },
    setCriteria(metric, value, ttl) { send('criteria', { metric, value: value ?? null, ttl }); },
  };

  window.addEventListener('message', ({ source, data }) => {
    if (source !== window.parent) return;
    if (data?.xiboDC === 'answer') {
      const callbacks = waiting.get(data.id);
      waiting.delete(data.id);
      const callback = data.ok ? callbacks?.done : callbacks?.error;
      if (typeof callback === 'function') callback(data.status, data.body);
    } else if (data?.xiboDC === 'start') {
      window.xiboDC.setDisplayTags(data.tags);
      const script = window.document.createElement('script');
      script.textContent = data.script;
      window.document.head.appendChild(script);
      window.xiboDC.initialise(data.dataSetId, data.params);
    }
  });

  const report = (level, text) => send('log', { level, text });
  window.addEventListener('error', ({ message, lineno }) => report('error', `${message} (line ${lineno})`));
  window.addEventListener('unhandledrejection', ({ reason }) => report('error', String(reason)));
  const { log } = window.console;
  window.console.log = (...args) => {
    log.apply(window.console, args);
    report('info', args.map(a => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
  };
}

const PAGE = `<!DOCTYPE html><html><head><script>(${connectorBridge})(window)</script></head><body></body></html>`;

/**
 * Run a data connector script until stop() is called.
 *
 * @param {Object} options
 * @param {string} options.script
 * @param {string} options.dataSetId
 * @param {string} options.params - Parameters of the event, as the CMS sends them
 * @param {Object<string, string>} [options.tags] - Tags of the display
 * @param {Object} options.host - What the script can use:
 *   setData(key, data) (throws if refused), notify(key), setCriteria(metric, value, ttl),
 *   request({ url, type, headers, data }) → Promise<{ status, body }>, log(level, text)
 * @param {HTMLElement} [options.parent] - Where the frame goes
 * @returns {{ stop: () => void }}
 */
export function runConnectorScript({ script, dataSetId, params, tags = {}, host, parent = document.body }) {
  const frame = document.createElement('iframe');
  frame.setAttribute('sandbox', 'allow-scripts');
  frame.hidden = true;
  frame.srcdoc = PAGE;

  // The frame has no origin that could be named here
  const send = (message) => frame.contentWindow?.postMessage(message, '*');
  const answer = (id, ok, status, body) => send({ xiboDC: 'answer', id, ok, status, body });

  const onMessage = ({ source, data }) => {
    if (!source || source !== frame.contentWindow) return;
    switch (data?.xiboDC) {
      case 'set':
        try {
          host.setData(data.dataKey, data.data);
          answer(data.id, true, 200, '');
        } catch (error) {
          answer(data.id, false, 400, error.message);
        }
        break;
      case 'notify':
        host.notify(data.dataKey);
        break;
      case 'criteria':
        host.setCriteria(data.metric, data.value, data.ttl);
        break;
      case 'request':
        host.request({ url: data.url, type: data.type, headers: data.headers, data: data.data }).then(
          ({ status, body }) => answer(data.id, status >= 200 && status < 300, status, body),
          (error) => answer(data.id, false, 0, error.message),
        );
        break;
      case 'log':
        host.log(data.level === 'error' ? 'error' : 'info', String(data.text).slice(0, 2000));
        break;
    }
  };

  window.addEventListener('message', onMessage);
  frame.addEventListener('load', () => {
    send({ xiboDC: 'start', script, dataSetId, params: decodeParams(params), tags });
  }, { once: true });
  parent.append(frame);

  return {
    stop() {
      window.removeEventListener('message', onMessage);
      frame.remove();
    },
  };
}
