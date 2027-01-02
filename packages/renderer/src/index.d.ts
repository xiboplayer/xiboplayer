// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
export const VERSION: string;

export interface RendererConfig {
  cmsUrl: string;
  hardwareKey: string;
}

export interface RendererOptions {
  fileIdToSaveAs?: Map<string, string>;
  getWidgetHtml?: (widget: any) => Promise<string | { url: string; fallback?: string }>;
  logLevel?: string;
}

export class LayoutPool {
  layouts: Map<number, any>;
  maxSize: number;
  hotLayoutId: number | null;
  has(layoutId: number): boolean;
  get(layoutId: number): any | undefined;
  add(layoutId: number, entry: any): void;
  clearWarmNotIn(keepIds: Set<number>): number;
  setHot(layoutId: number): void;
  evict(layoutId: number): void;
  clear(): void;
}

/** Is this a command for the player itself (xp:setState…), not one defined in the CMS? */
export function isPlayerCommand(code: string | null | undefined): boolean;

export class RendererLite {
  constructor(config: RendererConfig, container: HTMLElement, options?: RendererOptions);

  config: RendererConfig;
  container: HTMLElement;
  options: RendererOptions;
  currentLayout: any;
  currentLayoutId: number | null;
  regions: Map<string, any>;
  layoutPool: LayoutPool;
  activeOverlays: Map<number, any>;
  scaleFactor: number;
  offsetX: number;
  offsetY: number;
  _resizeSuppressed: boolean;

  on(event: string, callback: (...args: any[]) => void): () => void;
  emit(event: string, ...args: any[]): void;

  renderLayout(xlfXml: string, layoutId: number): Promise<void>;
  stopCurrentLayout(): void;
  preloadLayout(xlfXml: string, layoutId: number): Promise<boolean>;
  /** With the XLF: only when that version of the layout is the preloaded one */
  hasPreloadedLayout(layoutId: number, xlfXml?: string): boolean;
  /** Is this XLF a new version of the layout that is playing? */
  isLayoutChanged(layoutId: number, xlfXml: string): boolean;

  // SMIL State Track B — runtime xp:state wiring (plan 240).
  setStateStore(store: {
    get(path: string): unknown;
    has?(path: string): boolean;
    on?(event: string, handler: (...args: unknown[]) => void): () => void;
  } | null): void;
  getStateStore(): unknown | null;
  reevaluateXpIf(): void;

  /** Time zone in which the day parts of the design are read; null for the one of the computer. */
  setTimeZone(timeZone: string | null): void;
  /** DatasourceClient that gets the data for the items with `xpMatch`; null for none. */
  setDatasourceClient(client: { subscribe(...args: any[]): () => void } | null): void;

  renderOverlay(xlfXml: string, layoutId: number, priority?: number): Promise<void>;
  stopOverlay(layoutId: number): void;
  stopAllOverlays(): void;
  getActiveOverlays(): number[];

  navigateToWidget(targetWidgetId: string): void;
  nextWidget(regionId?: string): void;
  previousWidget(regionId?: string): void;
  /** One item forward or back in the only list of the layout; false when the caller has to change the layout */
  stepItem(direction: 1 | -1, wrap?: boolean): boolean;

  resumeRegionMedia(regionId: string): void;
  /** Load a video that failed again and go on from there (seconds), if it is still shown */
  reloadVideo(video: HTMLVideoElement, from: number): void;
  mediaFileReplaced(storedAs: string): void;
  pause(): void;
  resume(): void;
  isPaused(): boolean;
  showLayout(layoutId?: number): void;
  /** Make the next round of the playing layout ready; it starts at showLayout() */
  prepareReplay(layoutId: number, xlfXml?: string): Promise<void>;
  isReplayWaiting(): boolean;
  getCurrentLayoutId(): number | null;
  getCurrentLayoutTags(): string[];

  parseXlf(xlfXml: string): any;
  parseWidget(mediaEl: Element): any;

  calculateScale(layout: any): void;
  rescaleRegions(): void;

  updateLayoutDuration(): void;
  checkLayoutComplete(): void;
  hasActiveLayoutTimer(): boolean;
  isLayoutPlaying(): boolean;

  cleanup(): void;
}
