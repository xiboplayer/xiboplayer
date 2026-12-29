// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
import { describe, expect, it, vi } from 'vitest';
import { LayoutStatus } from './layout-status.js';

describe('LayoutStatus', () => {
  const setup = (everyLayout: boolean) => {
    const send = vi.fn();
    return { send, status: new LayoutStatus(send, () => everyLayout) };
  };

  it('tells the CMS about every layout when the profile asks for it', () => {
    const { send, status } = setup(true);
    status.layoutStarted(1);
    status.layoutStarted(2);
    status.layoutStarted(1);
    expect(send.mock.calls.flat()).toEqual([1, 2, 1]);
  });

  it('otherwise reports the first layout, and then once per collection', () => {
    const { send, status } = setup(false);
    status.collected(null); // nothing on screen yet
    status.layoutStarted(1);
    status.layoutStarted(2);
    expect(send.mock.calls.flat()).toEqual([1]);

    status.collected(2);
    status.layoutStarted(3);
    expect(send.mock.calls.flat()).toEqual([1, 2]);
  });

  it('reports the next layout when a collection ends between two layouts', () => {
    const { send, status } = setup(false);
    status.layoutStarted(1);
    status.collected(null);
    expect(send).toHaveBeenCalledTimes(1);
    status.layoutStarted(2);
    status.layoutStarted(3);
    expect(send.mock.calls.flat()).toEqual([1, 2]);
  });
});
