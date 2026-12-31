// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
export const VERSION: string;

export class ScheduleManager {
  schedule: any;
  setSchedule(schedule: any): void;
  getCurrentLayouts(): string[];
  getLayoutsAtTime?(date: Date): any[];
  setLocation(lat: number, lng: number): void;
  setDisplayProperties(settings: any): void;
  recordPlay(layoutId: string | number): void;
  isSyncEvent(layoutFile: string): boolean;
  getCurrentOverlays(): any[];
  nextSyncEventId(layoutId: string | number): string | number | undefined;
  getSyncLayout(scheduleId?: string | number): string | undefined;
  getScheduleId(layoutId: string | number): number;
  getCommands?(): any[];
  getDataConnectors(now?: Date): any[];
  getNextDataConnectorChange(now?: Date): Date | null;
  setCriteriaValues(updates: Array<{ metric: string; value: string; ttl: number }>): void;
  matchesCriteria(item: any, now?: Date): boolean;
}

export const scheduleManager: ScheduleManager;

export function calculateTimeline(queue: Array<{layoutId: string, duration: number}>, queuePosition: number, options?: any): any[];
export function parseLayoutFile(f: string | number): number;
export function parseLayoutDuration(xlf: string, videoDurations?: Map<string, number> | null): { duration: number; isDynamic: boolean };
export function buildScheduleQueue(schedule: any, durations: Map<string, number>): any[];
