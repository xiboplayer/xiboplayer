// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * Files that the widgets of a layout need: style sheets, scripts, fonts, pictures.
 *
 * The XLF does not name them. The CMS lists some of them for each layout, and
 * the pages of the widgets name the others. A layout waits only for files that
 * are being downloaded, so nothing waits when the CMS cannot be reached.
 *
 * The data of a widget (type `dataset`) is not one of them: the CMS can need
 * many minutes to have it, and the widget shows its own notice until then.
 */

/**
 * How long a layout waits for a file: from the first failure of its download
 * while others play, from the first look when there is nothing else to show
 */
const PATIENCE_MS = 5 * 60 * 1000;

const NOT_IN_A_NAME = /[^\w.%~+@-]+/;

/** An entry of the RequiredFiles list */
interface RequiredFile {
  type: string;
  id: string | number;
  saveAs?: string | null;
  path?: string | null;
}

export interface WidgetFilesDeps {
  isStored: (file: RequiredFile) => Promise<boolean>;
  /** The download of this file failed or takes long: decide again */
  onFailed: (name: string) => void;
}

const nameOf = (file: RequiredFile) => String(file.saveAs || file.id);

function decoded(name: string): string {
  try { return decodeURIComponent(name); } catch { return name; }
}

/**
 * Over SOAP the files of the widget modules come as media with a negative
 * number. The numbers of the player's own installer are among them.
 */
export function isModuleFile({ type, id }: RequiredFile): boolean {
  const number = Number(id);
  return type === 'media' && number < 0 && !(number < -200_000_000 && number > -300_000_000);
}

export class WidgetFiles {
  private coming = new Map<string, RequiredFile>();
  /** Files that could not be downloaded → end of the patience, or null when it is over */
  private failures = new Map<string, ReturnType<typeof setTimeout> | null>();
  /** Files that a layout waits for → next moment to decide again */
  private waits = new Map<string, ReturnType<typeof setTimeout>>();
  /** Files that neither arrived nor failed in that time */
  private late = new Set<string>();

  constructor(private readonly deps: WidgetFilesDeps) {}

  /** The files that the CMS wants here. Some of them can be stored already */
  expect(files: RequiredFile[]): void {
    this.coming = new Map(files
      .filter(f => (f.type === 'media' || f.type === 'static') && f.path && f.path !== 'null' && f.path !== 'undefined')
      .map(f => [nameOf(f), f]));
  }

  arrived(file: RequiredFile): void {
    const name = nameOf(file);
    this.coming.delete(name);
    clearTimeout(this.failures.get(name) ?? undefined);
    this.failures.delete(name);
    clearTimeout(this.waits.get(name));
    this.waits.delete(name);
    this.late.delete(name);
  }

  failed(file: RequiredFile, error: any): void {
    const name = nameOf(file);
    const giveUp = () => {
      this.failures.set(name, null);
      this.deps.onFailed(name);
    };
    if (String(error?.message).includes('Fetch failed: 404')) {
      clearTimeout(this.failures.get(name) ?? undefined);
      giveUp();
      return;
    }
    if (!this.failures.has(name)) this.failures.set(name, setTimeout(giveUp, PATIENCE_MS));
    this.deps.onFailed(name);
  }

  /**
   * Names of the files that have to arrive before a layout starts
   * @param listed - Names that the CMS gives for the layout
   * @param pages - HTML of its widgets
   * @param patient - Wait also for files that failed or take long: there is something else to show
   */
  async missing(listed: string[], pages: string[], patient: boolean): Promise<string[]> {
    if (pages.length === 0 || this.coming.size === 0) return [];
    const inPages = pages.flatMap(html => html.split(NOT_IN_A_NAME)).map(decoded);
    const names = [...new Set([...listed, ...inPages])].filter(name => this.coming.has(name));

    await Promise.all(names.map(async (name) => {
      const file = this.coming.get(name)!;
      if (await this.deps.isStored(file) && this.coming.get(name) === file) this.coming.delete(name);
    }));
    const missing = names.filter(name => this.coming.has(name) && (patient
      ? this.failures.get(name) !== null
      : !this.failures.has(name) && !this.late.has(name)));
    missing.forEach(name => this.watch(name));
    return missing;
  }

  /** A download can hang without an error, and then nothing else would wake the layout */
  private watch(name: string): void {
    if (this.waits.has(name)) return;
    this.waits.set(name, setTimeout(() => {
      this.waits.delete(name);
      this.late.add(name);
      this.deps.onFailed(name);
    }, PATIENCE_MS));
  }
}
