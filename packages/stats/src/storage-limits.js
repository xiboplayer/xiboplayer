// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * Storage and submission limits shared by StatsCollector and LogReporter.
 *
 * Both keep their records in IndexedDB until the CMS accepts them. Without
 * a bound, a player that produces records faster than it submits them, or
 * that stays offline for a long time, grows its database without limit.
 *
 * @module @xiboplayer/stats/storage-limits
 */

/** Records per submission in normal operation */
export const SUBMIT_BATCH = 50;

/** Records per submission while a backlog exists */
export const SUBMIT_BATCH_BACKLOG = 300;

/** Unsubmitted records from which on a backlog is assumed */
export const BACKLOG_THRESHOLD = 500;

/** Default maximum number of stored log records */
export const DEFAULT_MAX_LOGS = 10000;

/** Default maximum number of stored stat records */
export const DEFAULT_MAX_STATS = 100000;

/** Maximum number of stat records kept in memory while they cannot be written */
export const MAX_UNSAVED = 1000;

/** Check the record count after this many writes */
export const TRIM_EVERY_WRITES = 100;

/**
 * Batch size for the next submission, given the number of unsubmitted records.
 * @param {number} pending - Unsubmitted records
 * @returns {number}
 */
export function submissionBatchSize(pending) {
  return pending >= BACKLOG_THRESHOLD ? SUBMIT_BATCH_BACKLOG : SUBMIT_BATCH;
}
