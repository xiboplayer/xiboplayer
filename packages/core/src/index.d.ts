// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
export const VERSION: string;
export const CORE_EVENTS: Record<string, string>;

export interface PlayerCoreOptions {
  config: any;
  xmds: any;
  cache: any;
  schedule: any;
  renderer: any;
  xmrWrapper: any;
  statsCollector?: any;
  displaySettings?: any;
  cmsId?: string;
}

export class PlayerCore {
  constructor(options: PlayerCoreOptions);

  config: any;
  xmds: any;
  cache: any;
  schedule: any;
  renderer: any;
  statsCollector: any;
  displaySettings: any;
  xmr: any;
  currentLayoutId: number | null;
  collecting: boolean;
  offlineMode: boolean;
  syncConfig: any;
  syncManager: any;
  displayCommands: Record<string, { commandCode: string; commandString: string; validationString?: string }> | null;
  dataConnectorManager: any;

  on(event: string, callback: (...args: any[]) => void): void;
  once(event: string, callback: (...args: any[]) => void): void;
  off(event: string, callback: (...args: any[]) => void): void;
  emit(event: string, ...args: any[]): void;

  collect(): Promise<void>;
  setClient(xmds: any): void;
  collectNow(): Promise<void>;
  retryDownloads(): void;
  collectOffline(): void;

  getNextLayout(): { layoutId: number; layoutFile: string } | null;
  peekNextLayout(): { layoutId: number; layoutFile: string } | null;
  advanceToNextLayout(): void;
  advanceToPreviousLayout(): void;
  setCurrentLayout(layoutId: number): void;
  clearCurrentLayout(): void;
  clearPreparingLayout(layoutId?: number): void;
  isLayoutRequested(layoutId: number): boolean;
  layoutNotReady(layoutId: number, state?: { failed?: boolean; onScreen?: number | null }): void;
  layoutReady(layoutId: number): void;
  getCurrentLayoutId(): number | null;
  getLayoutDuration(layoutId: number | string): number | undefined;
  getPendingLayouts(): number[];
  pendingLayouts: Map<number, string[]>;
  setPendingLayout(layoutId: number, requiredMediaIds: string[]): void;
  isLayoutOverridden(): boolean;
  /**
   * duration: seconds that it stays, repeated if shorter; without it, one play.
   * changeMode: 'replace' (default) or 'queue' (after the active pushed layout).
   */
  changeLayout(layoutId: number | string, options?: { duration?: number; changeMode?: string }): Promise<void>;
  changeLayoutByCode(layoutCode: string): Promise<void>;
  overlayLayout(layoutId: number | string, options?: { duration?: number }): Promise<void>;
  revertToSchedule(): Promise<void>;
  updateCriteria(updates: Array<{ metric: string; value: string; ttl: number }>): void;
  overlayPlayed(layoutId: number): void;
  checkOverlays(): void;
  requestLayoutChange(layoutId: number): Promise<void>;

  notifyMediaReady(fileId: number | string, fileType?: string): void;
  notifyLayoutStatus(layoutId: number): Promise<void>;
  checkSchedule(): void;
  isCollecting(): boolean;
  hasCachedData(): boolean;
  isOffline(): boolean;
  isInOfflineMode(): boolean;

  executeCommand(commandCode: string, commands?: Record<string, { commandString: string; layoutId?: number | string }>): Promise<void>;
  handleTrigger(triggerCode: string): void;
  purgeAll(): Promise<void>;
  captureScreenshot(): Promise<void>;

  requestGeoLocation(): Promise<{ latitude: number; longitude: number } | null>;
  reportGeoLocation(data: { latitude: number | string; longitude: number | string }): void;

  submitMediaInventory(files: any[]): Promise<void>;
  blackList(mediaId: number, type: string, reason: string): Promise<void>;

  reportLayoutFailure(layoutId: number, reason: string): void;
  reportLayoutSuccess(layoutId: number): void;
  isLayoutBlacklisted(layoutId: number): boolean;
  getBlacklistedLayouts(): number[];
  resetBlacklist(): void;

  getDataConnectorManager(): any;
  updateDataConnectors(): void;
  refreshDataConnectors(): void;

  setSyncManager(syncManager: any): void;
  isInSyncGroup(): boolean;
  isSyncLead(): boolean;
  getSyncConfig(): any;

  setLayoutMediaStatus(layoutFile: string, ready: boolean, missing?: string[]): void;
  logUpcomingTimeline(): void;
  recordLayoutDuration(file: string, duration: number, final?: boolean): void;
  setupCollectionInterval(settings: any): void;
  updateCollectionInterval(newIntervalSeconds: number): void;

  _preparingLayoutId: number | null;

  cleanup(): void;
}
