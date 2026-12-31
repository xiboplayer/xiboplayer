// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * What to do with a video file that is complete on the disk and fails to play.
 *
 * Most of these errors say nothing about the file: when the graphics process of
 * the browser stops, every video that plays gets one. A file is suspect only
 * when it fails again at the same place without having played past it.
 */

/** Errors nearer than this are at the same place; playing on for longer is playing past it (s) */
export const SAME_PLACE_S = 5;
/** Errors of one file in several players within this time have one cause (ms) */
export const SAME_MOMENT_MS = 2000;
export const MAX_FILES = 50;
export const MAX_PLACES = 8;

/** Smaller steps back come from loading the file again, not from starting again (s) */
const REWIND_S = 1;

/** `give-up` is a `leave` that is said once: the new copy of the file fails as well */
export type VideoErrorAction = 'reload' | 'redownload' | 'leave' | 'give-up';

export interface PlaybackError {
  /** Seconds from the start of the file */
  place: number;
  /** The data could not be decoded or used: not the network, nor a stop */
  isDataError: boolean;
  /** Milliseconds */
  now: number;
}

interface FailingPlace {
  place: number;
  errors: number;
  dataErrors: number;
}

interface FileHistory {
  places: FailingPlace[];
  lastPlace: number;
  /** Players that failed at the same moment, and what was decided */
  occurrence: { since: number; players: Set<object>; action: VideoErrorAction };
  /** What each player has played without a jump since the file first failed */
  runs: WeakMap<object, { from: number; to: number }>;
  isDownloading: boolean;
  /** Where the copy failed that was replaced, until the new one plays past it */
  replacedFor: number | null;
  hasGivenUp: boolean;
}

export class VideoErrorHistory {
  private readonly files = new Map<string, FileHistory>();

  /** A player got an error with this file */
  failed(file: string, player: object, error: PlaybackError): VideoErrorAction {
    const history = this.open(file);
    const { occurrence } = history;
    if (error.now - occurrence.since < SAME_MOMENT_MS && !occurrence.players.has(player)) {
      occurrence.players.add(player);
      return occurrence.action === 'reload' ? 'reload' : 'leave';
    }

    const failing = this.placeOf(history, error.place);
    failing.errors++;
    if (error.isDataError) failing.dataErrors++;
    history.lastPlace = failing.place;
    // It goes on from here when it is loaded again
    history.runs.set(player, { from: failing.place, to: error.place });

    const action = this.decide(history, failing, error.isDataError);
    history.occurrence = { since: error.now, players: new Set([player]), action };
    return action;
  }

  /** A player has played the file up to here */
  played(file: string, player: object, place: number, hasEnded = false): void {
    const history = this.files.get(file);
    if (!history || history.isDownloading) return;

    let run = history.runs.get(player);
    if (!run || place < run.to - REWIND_S) {
      run = { from: place, to: place };
      history.runs.set(player, run);
    }
    run.to = place;

    const { from } = run;
    const isPast = (failing: number) => from <= failing && (hasEnded || place >= failing + SAME_PLACE_S);
    history.places = history.places.filter((failing) => !isPast(failing.place));
    if (history.replacedFor !== null && isPast(history.replacedFor)) {
      history.replacedFor = null;
      history.hasGivenUp = false;
    }
    if (!history.places.length && history.replacedFor === null) this.files.delete(file);
  }

  /** The file is being replaced by a new copy */
  redownloading(file: string): void {
    const history = this.open(file);
    history.isDownloading = true;
    history.replacedFor = history.lastPlace;
  }

  /** A new copy of the file is here */
  downloaded(file: string): void {
    const history = this.files.get(file);
    if (!history) return;
    if (!history.isDownloading) {
      this.files.delete(file); // Not asked for here: the CMS has another version
      return;
    }
    history.isDownloading = false;
    history.places = [];
  }

  forget(file: string): void {
    this.files.delete(file);
  }

  private decide(history: FileHistory, failing: FailingPlace, isDataError: boolean): VideoErrorAction {
    if (history.isDownloading) return 'leave';
    if (failing.errors === 1) return 'reload';
    if (!isDataError) return 'leave';
    if (failing.dataErrors === 1) return 'reload';
    if (history.replacedFor === null) return 'redownload';
    if (history.hasGivenUp) return 'leave';
    history.hasGivenUp = true;
    return 'give-up';
  }

  private placeOf(history: FileHistory, place: number): FailingPlace {
    const known = history.places.find((failing) => Math.abs(failing.place - place) < SAME_PLACE_S);
    if (known) return known;
    const failing = { place, errors: 0, dataErrors: 0 };
    history.places.push(failing);
    if (history.places.length > MAX_PLACES) history.places.shift();
    return failing;
  }

  private open(file: string): FileHistory {
    const history = this.files.get(file) ?? {
      places: [],
      lastPlace: 0,
      occurrence: { since: -Infinity, players: new Set<object>(), action: 'leave' as const },
      runs: new WeakMap(),
      isDownloading: false,
      replacedFor: null,
      hasGivenUp: false,
    };
    this.files.delete(file); // Last in the order: the oldest one goes first
    this.files.set(file, history);
    if (this.files.size > MAX_FILES) this.files.delete(this.files.keys().next().value!);
    return history;
  }
}
