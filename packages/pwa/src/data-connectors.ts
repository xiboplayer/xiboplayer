// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * Runs the scripts of the data connectors that are scheduled. The scripts are
 * required files named dataSet_<id>.js.
 */
import { connectorRequest, runConnectorScript } from '@xiboplayer/datasource';
import { PLAYER_API, createLogger } from '@xiboplayer/utils';

const log = createLogger('DataConnector');
const SCRIPT_NAME = /^dataSet_\d+\.js$/;

interface Options {
  md5: (content: ArrayBuffer) => string;
  /** A stored script is not the one the CMS describes: delete it and download it again */
  onDamaged: (name: string) => void;
}

export class DataConnectorScripts {
  private expected = new Map<string, string>(); // script → MD5 from the CMS
  private tags: Record<string, string> = {};

  constructor(private manager: any, private options: Options) {
    manager.setRunner((connector: any, host: any) => this.run(connector, host));
  }

  /** @param files - Required files from the CMS */
  setFiles(files: any[]): void {
    this.expected = new Map(files
      .map(f => [String(f.saveAs || f.id), f.md5] as [string, string])
      .filter(([name, md5]) => SCRIPT_NAME.test(name) && md5));
  }

  /** @param tags - Tags of the display, as name|value */
  setTags(tags: string[] = []): void {
    this.tags = Object.fromEntries(tags.map((tag) => {
      const [name, ...value] = tag.split('|');
      return [name, value.join('|')];
    }));
  }

  /** A file was downloaded */
  fileReady(name: string): void {
    if (SCRIPT_NAME.test(name)) this.manager.scriptChanged(name);
  }

  private run({ dataSetId, js, dataParams }: any, host: any): { stop: () => void } {
    let stopped = false;
    let running: { stop: () => void } | null = null;
    this.read(js).then((script) => {
      if (stopped || script === null) return;
      running = runConnectorScript({
        script, dataSetId, params: dataParams, tags: this.tags,
        host: {
          ...host,
          request: (request: any) => connectorRequest(request, { script: js }),
          log: (level: 'info' | 'error', text: string) => log[level](`[${js}] ${text}`),
        },
      });
    });
    return { stop: () => { stopped = true; running?.stop(); } };
  }

  /** The text of a script, or null if there is none that can be run yet */
  private async read(name: string): Promise<string | null> {
    if (!SCRIPT_NAME.test(name)) return null;
    const md5 = this.expected.get(name);
    try {
      const response = await fetch(`${PLAYER_API}/dependencies/${name}`, { headers: md5 ? { 'X-Store-MD5': md5 } : {} });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const content = await response.arrayBuffer();
      if (md5 && !response.headers.get('X-Stale-Cache') && this.options.md5(content) !== md5.toLowerCase()) {
        log.error(`${name} is damaged, downloading it again`);
        this.options.onDamaged(name);
        return null;
      }
      return new TextDecoder().decode(content);
    } catch (error: any) {
      // Over SOAP before version 7 the CMS schedules data connectors without sending their script
      log.warn(`${name} is not available yet: ${error.message}`);
      return null;
    }
  }
}
