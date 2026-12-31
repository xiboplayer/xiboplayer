// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
import { describe, it, expect, beforeEach } from 'vitest';
import { VideoErrorHistory, MAX_FILES, MAX_PLACES, SAME_MOMENT_MS, SAME_PLACE_S } from './video-error-history.js';

const FILM = '12.mp4';

describe('VideoErrorHistory', () => {
  let history: VideoErrorHistory;
  let now: number;
  let player: object;

  beforeEach(() => {
    history = new VideoErrorHistory();
    now = 0;
    player = {};
  });

  /** An error of its own: some time after the one before */
  const fail = (place: number, { file = FILM, by = player, isDataError = true, after = 60_000 } = {}) => {
    now += after;
    return history.failed(file, by, { place, isDataError, now });
  };

  const play = (from: number, to: number, by = player, file = FILM) => {
    for (let place = from; place <= to; place += 0.25) history.played(file, by, place);
  };

  const failNewCopy = () => {
    fail(60);
    expect(fail(60)).toBe('redownload');
    history.redownloading(FILM);
    history.downloaded(FILM);
  };

  describe('place', () => {
    it.each([
      ['the same', 60],
      ['a bit further', 60 + SAME_PLACE_S - 0.1],
      ['a bit before', 60 - SAME_PLACE_S + 0.1],
    ])('takes %s one as a repetition', (_, place) => {
      expect(fail(60)).toBe('reload');
      expect(fail(place)).toBe('redownload');
    });

    it.each([60 - SAME_PLACE_S, 60 + SAME_PLACE_S, 300])('takes one far away as a first error (%ss)', (place) => {
      fail(60);
      expect(fail(place)).toBe('reload');
    });

    it('finds the repetition also when another place failed in between', () => {
      fail(60);
      expect(fail(10)).toBe('reload');
      play(10, 58);
      expect(fail(60)).toBe('redownload');
    });
  });

  describe('kind of error', () => {
    it('loads the file again once, and then waits, when it is not the data', () => {
      const actions = [1, 2, 3, 4].map(() => fail(60, { isDataError: false }));
      expect(actions).toEqual(['reload', 'leave', 'leave', 'leave']);
    });

    it('needs two errors of the data to replace the file', () => {
      expect(fail(60, { isDataError: false })).toBe('reload');
      expect(fail(60)).toBe('reload');
      expect(fail(60, { isDataError: false })).toBe('leave');
      expect(fail(60)).toBe('redownload');
    });
  });

  describe('playing on', () => {
    it('forgets the error once the file played well past the place', () => {
      fail(60);
      play(60, 60 + SAME_PLACE_S);
      expect(fail(60)).toBe('reload');
    });

    it('does not forget it before', () => {
      fail(60);
      play(60, 60 + SAME_PLACE_S - 0.5);
      expect(fail(60)).toBe('redownload');
    });

    it('forgets it when the file played to its end', () => {
      fail(60);
      play(60, 62);
      history.played(FILM, player, 62, true);
      expect(fail(60)).toBe('reload');
    });

    it('counts a later showing from the start', () => {
      fail(60);
      play(0, 70);
      expect(fail(60)).toBe('reload');
    });

    it('does not count another player that was past the place already', () => {
      const other = {};
      fail(60);
      play(100, 130, other);
      history.played(FILM, other, 130, true);
      expect(fail(60)).toBe('redownload');
    });

    it('counts only what was played since the player started again', () => {
      const other = {};
      fail(60);
      play(100, 130, other);
      play(0, 70, other);
      expect(fail(60)).toBe('reload');
    });

    it('does not count another file', () => {
      fail(60);
      play(0, 100, player, '13.mp4');
      expect(fail(60)).toBe('redownload');
    });
  });

  describe('several players', () => {
    const other = {};

    it('takes errors at the same moment as one', () => {
      expect(fail(60)).toBe('reload');
      expect(fail(60, { by: other, after: 30 })).toBe('reload');
      play(60, 70);
      expect(fail(60)).toBe('reload');
    });

    it('takes a later error of the other player as a repetition', () => {
      fail(60);
      expect(fail(60, { by: other, after: SAME_MOMENT_MS })).toBe('redownload');
    });

    it('takes two errors of one player as two, however near', () => {
      fail(60);
      expect(fail(60, { after: 1000 })).toBe('redownload');
    });

    it('replaces the file once when both fail again together', () => {
      fail(60);
      fail(60, { by: other, after: 30 });
      expect(fail(60)).toBe('redownload');
      expect(fail(60, { by: other, after: 30 })).toBe('leave');
    });
  });

  describe('new copy', () => {
    it('starts from zero', () => {
      failNewCopy();
      expect(fail(60)).toBe('reload');
    });

    it('is not replaced when it fails the same way, which is said once', () => {
      failNewCopy();
      expect([1, 2, 3, 4].map(() => fail(60))).toEqual(['reload', 'give-up', 'leave', 'leave']);
    });

    it('is not replaced for another place either before it played past the first', () => {
      failNewCopy();
      expect(fail(20)).toBe('reload');
      expect(fail(20)).toBe('give-up');
    });

    it('may be replaced later when it played past the place', () => {
      failNewCopy();
      play(0, 70);
      expect(fail(60)).toBe('reload');
      expect(fail(60)).toBe('redownload');
    });

    it('is waited for', () => {
      fail(60);
      fail(60);
      history.redownloading(FILM);
      expect([fail(60), fail(0), fail(0)]).toEqual(['leave', 'leave', 'leave']);
    });

    it('forgets everything when the CMS sends another version of the file', () => {
      failNewCopy();
      fail(60);
      expect(fail(60)).toBe('give-up');
      history.downloaded(FILM);
      expect(fail(60)).toBe('reload');
      expect(fail(60)).toBe('redownload');
    });
  });

  describe('bounds', () => {
    it('forgets the file that failed longest ago', () => {
      for (let i = 0; i <= MAX_FILES; i++) fail(60, { file: `${i}.mp4` });
      expect(fail(60, { file: '1.mp4' })).toBe('redownload');
      expect(fail(60, { file: '0.mp4' })).toBe('reload');
    });

    it('forgets the first of too many places of a file', () => {
      for (let i = 0; i <= MAX_PLACES; i++) fail(1000 - i * 100);
      expect(fail(900)).toBe('redownload');
      expect(fail(1000)).toBe('reload');
    });
  });
});
