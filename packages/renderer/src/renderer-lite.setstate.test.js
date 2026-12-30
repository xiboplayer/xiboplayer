// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * RendererLite — a touch or a key changes the state (xp:setState,
 * xp:newState, xp:delState), and the items with xpIf follow.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { RendererLite } from './renderer-lite.js';
import { isPlayerCommand } from './state-commands.js';

const escapeXml = (text) => text.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

/** A layout with state, a button per command, and a text that depends on the state */
const design = ({ state = { language: 'ca' }, commands = [], xpIf = "language = 'en'", trigger = () => 'touch' } = {}) => `
  <layout width="1920" height="1080" duration="60">
    <region id="r0" width="1" height="1" top="0" left="0">
      <media id="init" type="xp-state-init" duration="0">
        <options><xpStateInit>${JSON.stringify(state)}</xpStateInit></options>
      </media>
    </region>
    <region id="r1" width="1920" height="800" top="0" left="0">
      <media id="english" type="text" duration="60">
        <options><text>Hello</text><xpIf>${escapeXml(xpIf)}</xpIf></options>
      </media>
    </region>
    ${commands.map((code, i) => `
    <region id="b${i}" width="200" height="200" top="850" left="${i * 250}">
      <action id="${i}" actionType="command" triggerType="${trigger(i)}" source="region" sourceId="b${i}"
              commandCode="${escapeXml(code)}"/>
      <media id="button${i}" type="text" duration="60"><options><text>Button</text></options></media>
    </region>`).join('')}
  </layout>`;

describe('RendererLite — state changed by touch or key', () => {
  let container;
  let renderer;

  const touch = (i = 0) => renderer.regions.get(`b${i}`).element.click();
  const isShown = () => {
    const el = renderer.regions.get('r1').widgetElements.get('english');
    return el.style.visibility === 'visible' && el.style.opacity !== '0';
  };
  const state = (path) => renderer.getStateStore().get(path);

  beforeEach(() => {
    vi.useFakeTimers();
    container = document.createElement('div');
    document.body.appendChild(container);
    renderer = new RendererLite(
      { cmsUrl: 'https://test.com', hardwareKey: 'test-key' },
      container,
      { fileIdToSaveAs: new Map() }
    );
  });

  afterEach(() => {
    renderer.cleanup();
    container.remove();
    vi.useRealTimers();
  });

  it.each([
    ['single quotes', "xp:setState:language:'en'"],
    ['double quotes', 'xp:setState:language:"en"'],
    ['no quotes', 'xp:setState:language:en'],
    ['a space before the value', "xp:setState:language: 'en'"],
  ])('shows the item for the chosen language: %s', async (_name, command) => {
    await renderer.renderLayout(design({ commands: [command] }), 1);
    expect(isShown()).toBe(false);

    touch();

    expect(state('language')).toBe('en');
    expect(isShown()).toBe(true);
  });

  it('hides the item again when another language is chosen', async () => {
    const commands = ["xp:setState:language:'en'", "xp:setState:language:'ca'"];
    await renderer.renderLayout(design({ commands }), 1);

    touch(0);
    expect(isShown()).toBe(true);
    touch(1);
    expect(isShown()).toBe(false);
  });

  it('works with a key', async () => {
    const xlf = design({ commands: ["xp:setState:language:'en'"], trigger: () => 'keyboard:2' });
    await renderer.renderLayout(xlf, 1);

    document.dispatchEvent(new KeyboardEvent('keydown', { key: '1' }));
    expect(isShown()).toBe(false);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: '2' }));
    expect(isShown()).toBe(true);
  });

  it('reaches a nested value, written with a slash or a point', async () => {
    const xlf = design({
      state: { kiosk: { language: 'ca' } },
      commands: ["xp:setState:kiosk/language:'en'", "xp:setState:kiosk.language:'ca'"],
      xpIf: "kiosk.language = 'en'",
    });
    await renderer.renderLayout(xlf, 1);

    touch(0);
    expect(isShown()).toBe(true);
    touch(1);
    expect(isShown()).toBe(false);
    expect(state('kiosk')).toEqual({ language: 'ca' });
  });

  it('reads true, false and numbers as such, and as text between quotes', async () => {
    const commands = [
      'xp:setState:value:true', 'xp:setState:value:false',
      'xp:setState:value:12.5', "xp:setState:value:'12.5'",
      'xp:setState:value:007', 'xp:setState:value:NaN',
      "xp:setState:value:''", 'xp:setState:value:',
    ];
    await renderer.renderLayout(design({ commands }), 1);

    const values = commands.map((_command, i) => { touch(i); return state('value'); });

    expect(values).toEqual([true, false, 12.5, '12.5', '007', 'NaN', '', '']);
  });

  it('closes a section that was opened: false does not count as text', async () => {
    const xlf = design({
      state: { isOpen: false },
      commands: ['xp:setState:isOpen:true', 'xp:setState:isOpen:false'],
      xpIf: 'isOpen',
    });
    await renderer.renderLayout(xlf, 1);

    touch(0);
    expect(isShown()).toBe(true);
    touch(1);
    expect(isShown()).toBe(false);
  });

  it('keeps colons and quotes that are part of the value', async () => {
    const commands = [
      "xp:setState:value:'https://example.com/a:b'", 'xp:setState:value:10:30',
      "xp:setState:value:l'estiu", "xp:setState:value:'l'estiu'", "xp:setState:value:'",
    ];
    await renderer.renderLayout(design({ commands }), 1);

    const values = commands.map((_command, i) => { touch(i); return state('value'); });

    expect(values).toEqual(['https://example.com/a:b', '10:30', "l'estiu", "l'estiu", "'"]);
  });

  it('creates and deletes a value', async () => {
    const commands = ["xp:newState:guest:'Anna'", 'xp:delState:guest'];
    await renderer.renderLayout(design({ commands, xpIf: "guest = 'Anna'" }), 1);
    expect(isShown()).toBe(false);

    touch(0);
    expect(isShown()).toBe(true);
    touch(1);
    expect(renderer.getStateStore().has('guest')).toBe(false);
    expect(isShown()).toBe(false);
  });

  it('changes the state once per touch, however many layouts were shown', async () => {
    const xlf = design({ commands: ["xp:setState:language:'en'"] });
    for (const layoutId of [1, 2, 3]) await renderer.renderLayout(xlf, layoutId);
    const onChange = vi.fn();
    renderer.getStateStore().on('change', onChange);

    touch();

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(isShown()).toBe(true);
  });

  it('works with a state set by the application, without one in the layout', async () => {
    const store = { set: vi.fn(), get: vi.fn(), on: () => () => {} };
    renderer.setStateStore(store);
    const xlf = design({ commands: ["xp:setState:language:'en'"] }).replace(/<region id="r0"[\s\S]*?<\/region>/, '');
    await renderer.renderLayout(xlf, 1);

    touch();

    expect(store.set).toHaveBeenCalledWith('language', 'en');
  });

  it.each([
    ['no value', 'xp:setState:language'],
    ['no name', "xp:setState::'en'"],
    ['no name to delete', 'xp:delState:'],
    ['a misspelt command', "xp:setstate:language:'en'"],
  ])('warns and changes nothing: %s', async (_name, command) => {
    await renderer.renderLayout(design({ commands: [command] }), 1);
    const onChange = vi.fn();
    renderer.getStateStore().on('change', onChange);
    const warn = vi.spyOn(renderer.log, 'warn');

    touch();

    expect(onChange).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(command));
  });

  it('leaves the commands of the CMS alone', async () => {
    await renderer.renderLayout(design({ commands: ['reboot'] }), 1);
    const warn = vi.spyOn(renderer.log, 'warn');
    const onAction = vi.fn();
    renderer.on('action-trigger', onAction);

    touch();

    expect(warn).not.toHaveBeenCalled();
    expect(onAction).toHaveBeenCalledWith(expect.objectContaining({ commandCode: 'reboot' }));
  });

  it('does not show an item whose day part is over', async () => {
    vi.setSystemTime(new Date(2026, 11, 30, 10, 59, 30));
    const xlf = design({ commands: ["xp:setState:language:'en'"] })
      .replace('<text>Hello</text>', '<text>Hello</text><xpDayPart>breakfast 07:00-11:00</xpDayPart>')
      .replace('</options>\n      </media>\n    </region>\n    \n', `</options>
      </media>
      <media id="always" type="text" duration="60"><options><text>Always</text></options></media>
    </region>`);
    expect(xlf).toContain('id="always"');
    await renderer.renderLayout(xlf, 1);
    await vi.advanceTimersByTimeAsync(40_000);

    touch();

    expect(isShown()).toBe(false);
  });
});

it.each([
  ["xp:setState:language:'en'", true],
  ['xp:unknown', true],
  ['reboot', false],
  ['', false],
  [undefined, false],
])('knows which commands are for the player itself: %s', (code, expected) => {
  expect(isPlayerCommand(code)).toBe(expected);
});
