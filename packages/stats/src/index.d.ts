// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
export const VERSION: string;

export interface StatEntry {
  id?: number;
  type: 'layout' | 'media' | 'event';
  layoutId: number;
  scheduleId: number;
  start: Date;
  end: Date | null;
  duration: number;
  count: number;
  submitted: 0 | 1;
  mediaId?: number;
  widgetId?: string | number | null;
  tag?: string;
  engagements?: Array<{ tag: string; duration: number; count: number }>;
}

export class StatsCollector {
  constructor(cmsId?: string, options?: { maxEntries?: number });
  db: IDBDatabase | null;
  maxEntries: number;
  init(): Promise<void>;
  setLocationProvider(provider: (() => { latitude: number; longitude: number } | null) | null): void;
  startLayout(layoutId: number, scheduleId: number, options?: { enableStat?: boolean }): Promise<void>;
  endLayout(layoutId: number, scheduleId: number): Promise<void>;
  startWidget(mediaId: number, layoutId: number, scheduleId: number, widgetId?: string | number, options?: { enableStat?: boolean }): Promise<void>;
  endWidget(mediaId: number, layoutId: number, scheduleId: number, widgetId?: string | number): Promise<void>;
  recordEvent(tag: string, layoutId: number, widgetId: number, scheduleId: number): Promise<void>;
  trim(): Promise<number>;
  getSubmissionBatchSize(): Promise<number>;
  getStatsForSubmission(limit?: number): Promise<StatEntry[]>;
  getAggregatedStatsForSubmission(limit?: number): Promise<StatEntry[]>;
  clearSubmittedStats(stats: StatEntry[]): Promise<void>;
  getAllStats(): Promise<StatEntry[]>;
  clearAllStats(): Promise<void>;
}

export function formatStats(stats: StatEntry[]): string;

export interface LogEntry {
  id?: number;
  level: string;
  message: string;
  category: string;
  timestamp: Date;
  submitted: 0 | 1;
}

export class LogReporter {
  constructor(cmsId?: string, options?: { maxEntries?: number });
  db: IDBDatabase | null;
  maxEntries: number;
  init(): Promise<void>;
  setLevel(cmsLevel: string): void;
  log(level: string, message: string, category?: string, extra?: any): Promise<void>;
  reportFault(code: string, reason: string, cooldownMs?: number): Promise<void>;
  getFaultsForSubmission(limit?: number): Promise<LogEntry[]>;
  error(message: string, category?: string): Promise<void>;
  audit(message: string, category?: string): Promise<void>;
  info(message: string, category?: string): Promise<void>;
  debug(message: string, category?: string): Promise<void>;
  trim(): Promise<number>;
  getSubmissionBatchSize(): Promise<number>;
  getLogsForSubmission(limit?: number): Promise<LogEntry[]>;
  clearSubmittedLogs(logs: LogEntry[]): Promise<void>;
  getAllLogs(): Promise<LogEntry[]>;
  clearAllLogs(): Promise<void>;
}

export function formatLogs(logs: LogEntry[], options?: { faultsAsEvents?: boolean }): string;

export interface FaultDetails { layoutId?: number; regionId?: string; widgetId?: string }
export function faultCode(code: string | number): number;
export class FaultList {
  add(code: string | number, reason: string, details?: FaultDetails): void;
  clear(code: string | number, details?: FaultDetails): void;
  submit(reportFaults: (json: string) => Promise<boolean>): Promise<void>;
}

export function formatFaults(faults: LogEntry[]): string;
