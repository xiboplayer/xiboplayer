// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
/** The player as a kiosk runs it: the local server with the built page, and a store of its own. */
import { mkdtempSync, rmSync } from 'fs';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import { tmpdir } from 'os';
import path from 'path';
import { startServer } from '../../../proxy/src/index.js';
import { computeCmsId } from '../../../utils/src/config.js';
import { PWA_DIST } from './cms-server';

export interface PlayerServer {
  url: string;
  /** Stops the server and deletes what it stored. */
  stop(): void;
}

/** @param config - what config.json holds: cmsUrl, cmsKey, hardwareKey, displayName… None: not set up yet */
export async function startPlayer(config?: { cmsUrl: string } & Record<string, unknown>, port = 0): Promise<PlayerServer> {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'xibo-player-'));
  const { server }: { server: Server } = await startServer({
    port, pwaPath: PWA_DIST, dataDir, relaxSslCerts: false,
    pwaConfig: config && { cmsId: computeCmsId(config.cmsUrl), ...config },
  });
  return {
    url: `http://localhost:${(server.address() as AddressInfo).port}/player/`,
    stop() {
      server.closeAllConnections();
      server.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}
