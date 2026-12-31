// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * Tests for the submission of proof of play: each record reaches the CMS once
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { StatsCollector, formatStats } from '@xiboplayer/stats';

describe('Submission of proof of play', () => {
  let player: any;
  let stats: any;
  let sent: string[];
  let answers: Array<(accepted: boolean) => void>;

  beforeEach(async () => {
    // The player starts when the page is loaded: not in this test
    vi.spyOn(document, 'readyState', 'get').mockReturnValue('loading');
    const { PwaPlayer } = await import('./main.js');
    player = new PwaPlayer();
    stats = new StatsCollector('submission');
    await stats.init();
    await stats.clearAllStats();
    sent = [];
    answers = [];
  });

  afterEach(() => {
    stats.db.close();
    vi.restoreAllMocks();
  });

  async function play(layoutId: number) {
    await stats.startLayout(layoutId, 7);
    await stats.endLayout(layoutId, 7);
  }

  const submit = (): Promise<void> => player.submitCollectedData({
    name: 'stats',
    pendingFlag: '_pendingFollowerStats',
    getItems: () => stats.getStatsForSubmission(),
    formatFn: formatStats,
    submitFn: (xml: string) => {
      sent.push(...[...xml.matchAll(/layoutid="(\d+)"/g)].map(match => match[1]));
      return new Promise(resolve => { answers.push(resolve); });
    },
    clearFn: (items: any[]) => stats.clearSubmittedStats(items),
  });

  it('does not send a record again while the CMS has not answered', async () => {
    await play(1);
    const first = submit();
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    await play(2);
    const second = submit();
    await new Promise(resolve => setTimeout(resolve, 50));
    answers.forEach(answer => answer(true));
    await Promise.all([first, second]);
    expect(sent).toEqual(['1']);

    const next = submit();
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    answers[1](true);
    await next;
    expect(sent).toEqual(['1', '2']);
    expect(await stats.getAllStats()).toEqual([]);
  });

  it('does not wait for ever for a submission without an answer', async () => {
    await play(1);
    submit();
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    const now = performance.now();
    vi.spyOn(performance, 'now').mockReturnValue(now + 11 * 60_000);

    const next = submit();
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    answers[0](true); // the late answer does not open the way for a third one
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(submit()).toBe(next);
    answers[1](true);
    await next;
    expect(await stats.getAllStats()).toEqual([]);
  });

  it('sends a record again after the CMS did not accept it', async () => {
    await play(1);
    for (const accepted of [false, true]) {
      answers = [];
      const submission = submit();
      await vi.waitFor(() => expect(answers).toHaveLength(1));
      answers[0](accepted);
      await submission;
    }
    expect(sent).toEqual(['1', '1']);
    expect(await stats.getAllStats()).toEqual([]);
  });
});
