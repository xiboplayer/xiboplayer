# Changelog

## 0.7.27 (2026-12-31)

- fix: start a layout only when the files of its widgets are here, so that no widget is missing
- fix: a layout whose time is over keeps its last picture until the next one is ready
- fix: keep the rotation going when a layout cannot be shown
- fix: keep a complete video file when its playback fails, instead of downloading it again
- fix: keep a looping video going, and show a widget that arrives late
- fix: play a layout pushed by the CMS until its time is over, then go on with the schedule
- fix: a layout that the CMS puts in the queue waits for its turn
- fix: send the CMS the screenshot that it asks for
- fix: run widgets only while they are seen
- fix: count every finished play exactly once, also the play that is cut when the player stops
- fix: keep CSS files in which the CMS put its own links, so that texts use the fonts of the CMS
- fix: PDFs with photographs need much less memory without a graphics card
- fix: the pages of a PDF follow each other without a white gap, each for its full time
- fix: each display shows its own layout of a synchronised event, and a single layout starts again on all of them together
- fix: a screen joins the lead of its own CMS, and the lead can change without a restart
- fix: say on an empty screen what the player waits for
- fix: save settings that come without the CMS address
- fix: answer a request for a part of a large file with the right bytes
- fix(electron): start the player with the Chromium sandbox
- fix(chromium): keep the browser's limit on history calls

## 0.7.26 (2026-12-31)

- fix(player): show a layout that changed in the CMS under the same number
- feat(settings,pwa): obey "Expire Modified Layouts": show the new version at once, or when the current one ends

## 0.7.25 (2026-12-30)

- fix(renderer): a layout that waits for its widgets is not stalled
- fix(proxy): run only the shell commands that the CMS has sent
- fix(proxy,stats): read long addresses in linear time and escape every statistics value
- fix(utils): read the log level of the configuration file again
- fix(settings): keep a one minute collection interval
- fix(schedule): play each layout once per round
- fix(renderer): show PDF widgets again with PDF.js 6
- fix(proxy): say why a request failed
- fix(renderer): commands that ran again or while hidden, items without duration
- fix(proxy): keep the configured CMS when config.json cannot be written
- fix(proxy): keep every store path inside the store folder
- fix(renderer): give a shell command its turn only when its conditions are met
- fix(pwa): delete the files of the old CMS completely after a transfer
- feat(pwa,proxy): move to another CMS when the CMS asks for it
- feat(renderer,proxy): run the shell command widget
- fix(renderer,pwa): change the state by touch, also with a quoted value
- fix(proxy): only trust scripts that the CMS sent under their own name
- feat(renderer,pwa): play an item only when the data matches
- fix(proxy): check store keys before using them as paths
- feat(settings,pwa): read day parts in the time zone of the display
- feat(renderer): play an item only during its day part
- feat(renderer,proxy): show HTML packages
- feat(renderer): read the hours of a day part
- fix(proxy): send files of HTML packages completely and open their folders
- feat(proxy): serve the files of HTML packages from the archive (unfinished)
- feat(core,datasource,proxy,pwa): run the data connectors of the CMS
- fix(proxy)!: check CMS certificates unless relaxSslCerts is true
- feat(proxy,utils): reach the CMS through an HTTP proxy
- perf(proxy): do not rewrite an unchanged config.json
- feat(proxy,xmds,cache,pwa): download files over SOAP
- fix(proxy): proxy the keys, init segments and tracks of HLS playlists
- fix(proxy): do not fetch streams from any address of this machine
- fix(proxy): keep only files that match the MD5 of the CMS
- feat(settings,pwa): hide the mouse pointer when the CMS disables the mouse
- fix(proxy): do not store a file whose last bytes were not written
- feat(settings,stats,pwa): record the position with the proof of play
- fix(proxy): do not lock a file whose directory cannot be created
- fix(proxy): store a part of a file only as what it is
- feat(settings,pwa): tell the CMS the current layout as the profile asks
- fix(proxy): serve a partly downloaded file only as far as it goes
- fix(proxy): answer requests beyond the end of a file
- feat(core): send HTTP commands through the local server
- feat(settings,pwa): send screenshots in the size set in the CMS
- feat(settings,cache): download as many files at once as the CMS allows
- feat(pwa,core,schedule): show the overlays scheduled in the CMS
- fix(proxy): refuse web pages from elsewhere on a sync relay without secret
- fix(proxy): survive broken clients of the sync relay
- fix(proxy): refuse malformed addresses on the sync port
- fix(pwa): never leave an overlay that is no longer wanted
- fix(renderer,pwa): end an overlay that is pushed again while shown
- fix(core,pwa): keep asking the CMS until a new display is approved
- fix(core): count the duration of a pushed layout from its last push
- fix(renderer): let touches around an overlay reach the layout
- fix(renderer): show all widgets of a canvas region in preloaded layouts
- fix(xmds): read the files each layout depends on
- feat(proxy): send the HTTP commands of the CMS to devices
- fix(proxy): run CMS commands that contain a pipe
- fix(proxy): relay sync messages of joined clients only
- fix(core): send HTTP commands with their method, headers and body
- fix(proxy): recover from damaged file metadata in the store
- fix(proxy): release the write lock when a file cannot be stored
- fix(schedule,core,xmr): evaluate the schedule criteria the CMS sends
- fix(proxy): never pass off a broken transfer as complete
- fix(proxy): survive an API answer that breaks off
- fix(proxy,cache): let slow downloads finish
- fix(schedule): count layouts without a duration in share of voice
- fix(proxy): send the access token to the CMS only
- fix(proxy): serve the player page only and limit what is fetched for it
- fix(xmds,pwa): keep the statistics of sync group followers apart
- fix(core,pwa): move everything to REST when it comes back
- fix(core,pwa,renderer): show overlays pushed over XMR on top of the layout
- feat(proxy): warn at start when CMS certificates are not checked
- fix(proxy): fail to start when the port is taken
- feat(pwa,proxy): send a page heartbeat to the local server
- fix(proxy): pass on compressed API answers correctly
- fix(proxy): answer 504 when the CMS does not reply to a SOAP call
- fix(cache): do not count media in use as orphaned
- fix(core,proxy): delete the files the CMS asks to delete
- fix(core,cache,pwa): never lose a download request
- fix(cache,proxy,pwa): download files again when they change on the CMS
- fix(cache,proxy,pwa): resume interrupted large downloads
- fix(stats,pwa): raise and clear player fault alerts in the CMS
- fix(xmds): report the text of SOAP faults and do not repeat the call
- fix(stats,pwa): credit proof of play to the right widget and event
- fix(stats): send each play once when statistics are aggregated
- fix(pwa,xmds): refresh the data of widgets over SOAP
- fix(core): do not connect to XMR when the CMS disables it
- fix(xmr): notice a dead connection in 90 seconds, not 15 minutes
- fix(xmr): ignore late events of a replaced socket
- fix(renderer): drop layout-level touch actions when the layout ends
- fix(renderer): fire touch actions over widgets shown in an iframe
- fix(renderer): keep drawers hidden in preloaded and overlay layouts
- fix(core,xmds): resolve layout codes in navLayout actions
- fix(proxy): keep credentials out of the log
- fix(core): do not call GetWeather over XMDS v5
- fix(utils): bring the hardware key back from its IndexedDB backup
- fix(xmds): read display tags as name|value
- fix(xmds,core): run CMS commands sent in the real RegisterDisplay format
- fix(proxy): survive a damaged config.json
- fix(core): run each scheduled command once, also across restarts
- fix(proxy): embed any configuration value safely in the player page
- fix(proxy): keep configuration and control routes for the player page
- fix(security): patch high ws and moderate qs vulnerabilities
- feat(pwa): size and place the player from the display profile
- fix(core): apply the cached display settings on an offline start
- feat(settings): read the player area from the display profile
- fix(pwa): pass the CMS log level to the log reporter and use backlog batch sizes
- fix(stats): store logs at the CMS log level and bound the log and stats stores
- feat(utils): add countByIndex and trimOldest IndexedDB helpers
- fix(renderer): rescale HTML widgets after the display size changes
- fix(pwa): restore stored media names offline
- fix(core): restore cached file list on offline start
- fix(settings): honour the CMS screenShotRequestInterval setting
- fix(deps): patch HIGH vulns + fix CodeQL analyze mismatch (weekly audit 2026-10-26)
- fix(xmds): send SubmitScreenShot image as xsd:base64Binary
- fix(settings): treat equal download window start/end as no restriction
- fix(cms-testing): fully serialize integration test files
- fix(cms-testing): pass resolutionId to editLayoutBackground
- fix(cms-seed): grant the seeded OAuth app the "all" scope
- fix(ci): bump pinned .github SHA to pull the CMS health-endpoint fix
- fix(test-stack): use images that exist and probe an endpoint that answers
- fix(cms-testing): add missing e2e-helpers.js
- fix(publish): patch xiboplayer-www dispatch URL to new org slug
- fix(publish): drop explicit pnpm version (packageManager in package.json wins)
- feat(sw): extract shared URL routing helpers from request handlers
- feat(sw): RequestHandlerBrowser + JWT→SW bridge for browser mode
- feat(sw): ContentStoreBrowser — CacheStorage/IndexedDB backend for browser mode
- feat(pwa): CMS-direct setup flow (online-only mode)
- feat(renderer): TB3 setvalue dispatcher — xp:setState/newState/delState

## Unreleased

### Breaking

- **The local server checks certificates** unless `relaxSslCerts` is `true` in config.json (the boolean, not the text `"true"`). Before upgrading a player whose CMS has a self-signed or private certificate, install that certificate on the computer or set `relaxSslCerts`. A request that fails now says why, for example `The certificate of cms.example.com is not accepted (DEPTH_ZERO_SELF_SIGNED_CERT)`.

## 0.7.24 (2026-09-05)

### Build

- **Dependency refresh** — biome 2.5, playwright 1.62, vite 8.2, ws 8.21, bonjour-service 1.4; jsdom 30, TypeScript 7 + @types/node 26, pdfjs-dist 6. vitest stays on 4.x (5.0 breaks 8 xmds tests, #420).
- **Fedora 43 and 44** RPM wrappers (electron, chromium) build from this version.

### CI

- **Nightly integration job restored** — `packages/cms-testing/tests/e2e/e2e-helpers.js` was never committed; every spec imported it.
- **Publish workflow** dispatches the docs regeneration to the renamed `xiboplayer` org and pins `xiboplayer/.github@cb1cc45`.

## 0.7.12 (2026-04-02)

### Build

- **Split Vite builds** — App and Service Worker now build independently. SW gets its own chunk graph, fixing `window/document is not defined` errors in worker context.
- **Major dependency upgrades** — vite 8, typescript 6, jsdom 29, pdfjs-dist 5, @vitest/ui 4, @types/node 25.
- **PDF worker updated** to 5.6.205 (matches pdfjs-dist 5).

### Code Quality

- **Biome linter** — Added `@biomejs/biome` with project-tuned config. `pnpm lint` for lint-only checking; auto-fixed `isNaN()` → `Number.isNaN()` and optional chaining across 11 files.
- **Coverage thresholds** — Workspace-wide minimums: 50% lines/functions/statements, 40% branches (current: 62%/57%/64%).
- **Vitest v4** — Aligned all 14 packages from `^2.1.9` to `^4.1.2`. All tests pass.

### Refactoring

- **LayoutBlacklist extracted from PlayerCore** — Self-contained class with 14 dedicated tests. PlayerCore delegates instead of managing the Map directly. Public API unchanged.
- **Removed orphaned core dev harness** — `packages/core/vite.config.js` and `index.html` were from when core was independently runnable.
- **Removed broken cache export** — `./download-client` pointed to a non-existent file.
- **Removed duplicate vitest setup** — `stats/vitest.setup.js` double-installed fake-indexeddb.

### Features

- **Shared hardware module** (`@xiboplayer/proxy/hardware`) — GPU detection via `/sys/class/drm` and adaptive memory tuning, shared between Electron and Chromium. Includes CLI bridge (`bin/detect-hardware.js`) for bash callers.
- **MCP server expanded** — Now indexes kiosk scripts, AI service, and Ansible playbooks. New CI/CD tools: `list_workflow_runs`, `list_releases`, `check_version_drift`, `list_open_prs`.
- **MCP server path fix** — Updated stale `xiboplayer-pwa` path to `packages/pwa` after monorepo migration.

### Bug Fixes

- **EventEmitter error boundary** — `emit()` now wraps each listener in try/catch, preventing a throwing listener from breaking the delivery chain.
- **Removed unused imports and obsolete ts-expect-error directives** after TypeScript 6 upgrade.

### Testing

- **27 PWA unit tests** — `parseBody`, `containedRect`, `getMediaIds`, Interactive Control routing.
- **14 LayoutBlacklist tests** — threshold behavior, success recovery, independent tracking, custom thresholds.
- **1670 total tests** (up from 1614).

### Infrastructure

- **Dependabot** added for npm + GitHub Actions.
- **Updated all npm dependencies**.
- **README** updated with test count and lint command.

## 0.7.11 (2026-03-31)

### Bug Fixes

- **setup.html redirect** — Use relative path for PWA index redirect.

## 0.7.10 (2026-03-30)

### Bug Fixes

- **ContentStore deferred on first boot** — The proxy no longer creates an empty `shared/media/` directory before CMS is configured. ContentStore initialization is deferred until the user submits CMS credentials via the setup page.

### Shell Updates (Chromium)

- **unclutter** added as `Recommends` dependency — hides the mouse cursor in kiosk mode.

### Infrastructure

- **New Ed25519 GPG signing key** (`Xibo Players <packages@xiboplayer.org>`) for both RPM and DEB packages. The old RSA subkey was incompatible with Debian Trixie's `sqv` signature verifier.
- **`xiboplayer-release-43-7`** ships the new key. Users upgrading from older releases need one-time `--nogpgcheck` install.

## 0.7.9 (2026-03-29)

### Bug Fixes

- **Preload race fix** — When a background preload (75%/90% timer) was in-flight, `prepareLayout()` returned immediately and `showLayout()` failed with "not in preload pool". Now stores the preload promise and awaits it instead of skipping, ensuring the layout is in the pool before showing.

### Shell Updates (Chromium)

- **GPU rasterization** — Added `--ignore-gpu-blocklist`, `--enable-gpu-rasterization`, `--enable-zero-copy`, `CanvasOopRasterization`, `--renderer-process-limit=1`, `--disable-gpu-process-crash-limit`. Moves raster/composite work from renderer CPU to GPU process. **Chromium CPU dropped from 91% to 5% in production.**
- **512x512 tile size** — `--default-tile-width=512 --default-tile-height=512` reduces raster jobs for fullscreen signage content.

### Performance (9h production run, kiosk fullscreen, v0.7.9)

| Metric | Electron | Chromium |
|--------|----------|----------|
| CPU avg | 5% | 4-5% |
| PSS avg | 81 MB | 355 MB |
| Crashes | 0 | 0 |
| Stalls | 0 | 0 |
| SharedImage errors | 10 | 6 |

Both players now achieve **CPU parity at 4-5%** in production fullscreen mode. The GPU rasterization flags were the key — Chromium's renderer CPU dropped from 52% to 2% by offloading raster work to the GPU process (Skia software rasterization, not DRM hardware).

## 0.7.8 (2026-03-27)

### Bug Fixes

- **Layout stall fix** — Layouts no longer get stuck when the video finishes but no timer fires. Added `LAYOUT_ALREADY_PLAYING` handler in main.ts that checks `renderer.hasActiveLayoutTimer()` on each collect cycle. If the timer is missing (e.g. after GPU crash/recovery or restart), the layout is stopped and re-prepared with fresh region timers.
- **Deferred video texture release** — `LayoutPool.releaseMediaElements()` now defers via `requestAnimationFrame()` before destroying video textures. Gives the compositor one frame to stop referencing old textures, reducing SharedImageManager "non-existent mailbox" errors from ~2/5min to near zero.
- **HLS stream and iframe cleanup** — `_hideWidget()` now destroys HLS.js instances and cleans up media elements inside same-origin iframes. Cross-origin iframes are set to `about:blank`. Prevents memory leaks from long-running HLS streams.

### Features

- **GPU auto-detection** — Both Electron and Chromium now scan `/sys/class/drm` for available GPUs, resolve render nodes, and select the best one. On hybrid GPU systems (Optimus/PRIME), prefers the display GPU since render-only GPUs can't share framebuffers on Wayland. Override via `--gpu=nvidia|intel|amd|auto|/dev/dri/renderDNNN`, `XIBO_GPU` env var, or `"gpu"` key in config.json.
- **GPU crash recovery** — `app.disableDomainBlockingFor3DAPIs()` + `--disable-gpu-process-crash-limit` allow indefinite GPU recovery instead of permanent software fallback after ~10h.
- **`--server-port` CLI arg** for Electron (in addition to `--port`).
- **Config management in RPM/DEB** — `apply.sh`, `clean.sh`, config templates, and `secrets.env.example` now packaged in both Electron and Chromium RPMs/DEBs.

### Shell Updates

- **Electron: removed `--no-zygote`** — Confirmed by Electron maintainer that GPU flags are properly propagated to zygote-spawned processes (electron/electron#50462, PR #50509). Tested: GPU active, fewer SharedImage errors than with `--no-zygote`.
- **Electron 41.0.4 → 41.1.0**
- **Fedora 43 + 44 RPM builds** for both Electron and Chromium.

### Performance (47h Chromium production run, v0.7.7 stripped services)

- Chromium: 0 crashes, 3 SharedImage errors in 47h
- Chromium memory: stable sawtooth 362–1225 MB child PSS (no leak)
- Chromium FDs: 748 → 918 (+3.8/hr — negligible)
- Chromium GPU: 83,608s DRM render (23.2h active compositing)
- Electron GPU auto-detect: Intel selected on Optimus laptop, NVIDIA correctly skipped

## 0.7.7 (2026-03-26)

### Bug Fixes

- **Triple preload prevention** — `preloadLayout()` guards against in-flight preloads. The 75%/90% preload timers could both fire before the async preload completed, tripling DOM nodes (77→141) and heap (37→76 MB) for complex layouts like Layout 520 (6 regions + webpage). Guarded at both renderer and platform layer.
- **Video GPU buffer release** — `_hideWidget()` now calls `removeAttribute('src') + load()` on video elements to force immediate release of decoded GPU texture buffers (dmabufs). Paused videos no longer hold texture memory until layout pool eviction.

### Shell Updates

- **Chromium kiosk: stripped Chrome services** — Disabled 11 unnecessary background services (`--disable-background-networking`, `--disable-client-side-phishing-detection`, `--disable-sync`, `--disable-domain-reliability`, `--no-pings`, `--disable-breakpad`, etc.). This eliminated the renderer memory leak, FD growth, and crash triggers that affected all previous Chromium runs.

### Performance (3h overnight profiling, v0.7.7 stripped vs v0.7.6)

- Chromium renderer: sawtooth 200–770 MB (was monotonic 272→1,900+ MB)
- Chromium GPU PSS: stable 53 MB (was 200–400 MB growing)
- Chromium FDs: stable 700–975 (was growing to 3,967)
- Chromium crashes: zero (was SIGABRT at 7h or 500% CPU at 4h)
- Layout 520 DOM: 77 nodes (was 141 from triple preload)
- SharedImage errors: reduced to ~14/hour (was hundreds)

### Diagnostics

- Enhanced `[Resources]` per layout swap: DOM nodes, video elements (with/without src), canvases, iframes, images, audio, preload wrappers, blob URLs, V8 heap

## 0.7.6 (2026-03-25)

### Bug Fixes

- **Layout timer: no more 30s deferral** — `_hasUnprobedVideos()` now only checks video widgets (was triggering on rss-ticker with `useDuration=0`). Uses `_durationFromMetadata` flag to skip deferral when layout duration was already updated from video metadata during preload. Layouts start on time instead of 30s late.
- **Offline playback** — Players keep cycling cached layouts when CMS is offline. Removed download queue short-circuit in `checkAllMediaCached()` — always HEAD-check the content store directly since the queue state can be stale after completed downloads.
- **XLF storage in content store** — Layout XLFs were fetched but never written to the content store. `prepareLayout()` used `store.get()` which always returned null on fresh installs. Now `store.put()` writes XLF immediately after fetch, unifying storage for XMDS and REST transports.
- **Download/cache race condition** — Proxy `res.end()` fired before `commit()` renamed `.tmp` to `.bin`. Browser HEAD checks raced the file commit, getting 204 (not found). Fixed: `res.end()` now waits inside `writeStream.end()` callback, after `commit()`.
- **Download manager key mismatch** — `enqueueFile` used URL path format (`player/api/v2/media/file/42.jpg`) but DownloadQueue uses `type/id` format (`media/42`). `getTask()` always returned null, `removeCompleted()` was a no-op, completed tasks leaked in the active queue. Fixed: use `type/id` format for all download manager calls.

### Shell Updates

- **Electron 40.8.3 to 41.0.3** (Chrome 144 to 146) — `--no-zygote` flag fixes Wayland GPU process spawning. GPU process now receives proper `--ozone-platform=wayland`, `--render-node-override`, and `WaylandLinuxDrmSyncobj` flags. GPU CPU: 66% to 8%. GPU memory leak: eliminated. ([electron#50455](https://github.com/electron/electron/issues/50455))
- **Chromium kiosk optimization** — `--disable-extensions` and `--disable-features=SpareRendererForSitePerProcess` for single-origin signage.

### Performance

- Electron GPU PSS: 1,711 MB (leaking) to 150 MB (stable) with `--no-zygote` fix
- Electron total CPU: 48% to 7% (hardware GPU compositing vs software fallback)
- Layout transitions: immediate (was 30s delay for layouts with `useDuration=0` non-video widgets)
- Fresh installs: layouts play immediately instead of stuck on "Downloading layout"
- Offline: cached content plays through CMS outages
- 1629 unit tests passing

## 0.7.5 (2026-03-23)

### Bug Fixes

- **Store protocol: zero console errors** — `/store/*` HEAD and GET routes return 204 No Content (not 404) for non-existent files. Chromium logs 404 as "Failed to load resource" but silently ignores 204. Incomplete chunked files return 200 with `X-Store-Complete: false` header. StoreClient checks status 200 (not `ok`) to distinguish cached from missing.
- **In-memory cache tracking** — `_cachedMediaKeys` Set tracks confirmed-cached files, skipping HEAD requests entirely for known files. `checkAllMediaCached` and `checkTimelineMediaStatus` also check `downloadManager.getTask()` to skip files actively downloading. Reduces 82 console errors to 0 on fresh start.
- **Enqueue HEAD check regression** — `enqueueFile` checked `headResp.ok` which is true for 204, causing files to be skipped for download. Fixed to check `headResp.status === 200`.
- **Logger logLevel override** — Logger now reads `xibo_config.logLevel` from localStorage as a local override source. CMS `registerDisplay` can no longer downgrade debug→error when config explicitly sets debug.
- **Setup redirect preserves URL params** — Polling success redirect now carries `?logLevel=DEBUG` query string to index.html.
- **Stale timeline ⚠ badges** — `pendingLayouts` cleared on successful `prepareLayout`, not only when layout plays. Eliminates stale missing-media badges for layouts that are cached but haven't played yet.

### Stats

- 1629 unit tests passing, 0 skipped
- Zero console errors on fresh start (was 82 in v0.7.4)
- Verified: 5 complete rotations on Electron, 9+ layout plays on Chromium, both stable over 1h 40min+

## 0.7.4 (2026-03-22)

### Bug Fixes

- **Preloaded video autoplay** — `_restartMediaElement` now always calls `play()` for preloaded-then-paused videos. Previously gated on `seeked` event or `readyState>=2`, neither of which fires for videos paused at `currentTime=0`. Latent since v0.2.0. (#291)
- **Preloaded video duration** — `createdForLayoutId` now uses `_preloadingLayoutId` during preload instead of `currentLayoutId`. Duration updates were rejected for preloaded layouts, causing 10s fallback instead of actual video duration. Latent since v0.5.10. (#291)
- **Collecting lock race** — fixed re-entrant collection cycles when XMR `collectNow` arrives during an in-flight collection
- **S3 URL expiry** — download tasks now detect and skip expired signed URLs, waiting for next collection cycle to get fresh ones
- **Double XML parse** — `getMediaIds` and `fetchWidgetHtml` now share a single `DOMParser` pass
- **Playwright e2e exclusion** — e2e tests excluded from vitest runner (run separately via Playwright)

### Refactoring

- **Proxy** — cached index.html serving, IC handler factory, shared `parseRange` helper
- **Stats/logs** — merged `submitStats`/`submitLogs` into unified submit, extracted `reportFault` helper
- **Schedule** — consolidated logger conventions, sync cleanup

### Stats

- 1629 unit tests passing, 0 skipped

## 0.7.3 (2026-03-21)

### Bug Fixes

- **Chunked download write race** — per-chunk write locks in ContentStore prevent concurrent writes to the same chunk file. Two requests (download pipeline + browser playback) could previously race on the same `.tmp` file, causing data corruption that triggered FFmpeg demuxer errors and the corruption handler deleting entire multi-GB files. (#285)
- **CMS fetch timeout scaling** — proxy timeout is now `30s + 1s/MB` based on `X-Store-Chunk-Size` header. The fixed 30s timeout was too short for 100MB chunks over typical connections, causing `ERR_CONTENT_LENGTH_MISMATCH` and retries.
- **Incomplete chunked file routing** — `X-Store-Chunk-Index` header distinguishes download pipeline requests (fall through to CMS) from browser playback requests (serve from store). Previously all requests for incomplete files were served from store, returning 404 for missing chunks. (#283)
- **API client credentials persistence** — `apiClientId`/`apiClientSecret` now saved to `config.data` (was set on instance, never persisted to localStorage/config.json). Auto-authorization worked once but credentials were lost on restart.
- **Setup config flow** — setup.html always POSTs to proxy `/config` first (was exclusively using `electronAPI.setConfig` in Electron, which only writes config.json without updating proxy's in-memory config). REST auth now works immediately after configuration on all players.
- **Electron IPC allowlist** — added `apiClientId`/`apiClientSecret` to the `set-config` IPC handler allowlist (xiboplayer-electron#28).
- **RendererLite type declaration** — added missing `resumeRegionMedia()` to `index.d.ts`.
- **Preload blob URL routing** — `_preloadingLayoutId` now reset after widget creation loop, preventing blob URLs from being tracked against the wrong layout
- **Overlay XIC completion** — removed identical ternary branches in `_advanceRegion` that caused overlay interactive control events to spuriously trigger main-layout completion checks
- **Advertise-sync port** — removed undefined `serverPort` reference in `POST /system/advertise-sync` endpoint (was silently defaulting to 8765)
- **API proxy headers** — use `SKIP_HEADERS` constant in API forward proxy, preventing stale `content-length` from being forwarded to clients
- **XLF fetch logging** — log warning on XLF fetch failure in `enqueueDownloads` instead of silently swallowing errors

### Tests (42 new)

- cacheThrough integration: chunk routing, timeout scaling, HEAD store checks (13)
- ContentStore write lock concurrency (4)
- POST /config credential merging (4)
- Config data persistence, env vars, extractPwaConfig (11)
- Timeline vs playback consistency (6)
- Renderer preload layout ID tracking (4)

### Refactoring (Code Audit)

- **Dead code removed** — PlayerState class, 5 dead methods (enqueueForLayout, prioritize, awaitAllPrepared, getMaxActivePriority, processOverlays), widgetTimers field, getCacheKey, _countUnsubmitted. Fixed stale type declarations (makeHot→setHot, remove→evict). Unexported internal fnvHash.
- **Stats/logs consolidation** — extracted shared `queryByIndex`/`deleteByIds` IDB helpers, `formatDateTime`/`escapeXml` formatters, and `enrichStatus` for notifyStatus
- **Renderer consolidation** — merged renderTextWidget/renderGenericWidget into `_renderIframeWidget`, extracted `_clearLayoutTimers` and `_createRegionEntry` helpers
- **Core split** — extracted `_processRegistration` and `_applyNewSchedule` from 253-line `collect()`, replaced `schedule._scheduleQueue` leak with `invalidateQueue()`
- **PWA split** — extracted `setupSyncEventHandlers`, `setupDownloadEventHandlers`, `setupCommandEventHandlers` from 479-line `setupCoreEventHandlers()`, merged duplicate `REGISTER_COMPLETE` handler
- **CORE_EVENTS** — added `CACHE_ANALYSIS`, `SUBMIT_FAULTS_REQUEST`, `COLLECTION_INTERVAL_SET` constants
- **Proxy cleanup** — removed redundant dynamic `import('stream')`

### Stats

- 99 audit findings addressed (5 bugs, 18 dead code, 24 duplications, 18 complexity)
- Net code reduction: ~900 lines removed
- 1629 unit tests passing, 0 skipped

## 0.7.2 (2026-03-20)

### Features

- **Shared content cache** — all player instances on the same machine share a single ContentStore at `~/.local/share/xiboplayer/shared/cache/{cmsId}/media/`. A 4-display video wall downloads each file once instead of 4 times. Safe: atomic writes via temp+rename.
- **Cache migration** — on first startup, hardlinks files from old per-instance cache dirs to the shared path, then removes old dirs. Zero-copy, instant. Remove after v0.7.3.
- **Playwright e2e tests (T1)** — 10 end-to-end tests covering setup screen, config injection, CMS registration, schedule fetch, keyboard controls (D, S), and status bar.

### Fixes

- **Startup layout storm** — layouts no longer cycle at 60s on non-fresh starts. Root cause: `_hasUnprobedVideos()` checked `widget.duration === 0` but XLF always provides `duration="60"` for videos with `useDuration=0`. Fix: check `widget._probed` flag set by `loadedmetadata` event.
- **POST /config preserves controls** — sync persist no longer strips `controls` and `logLevel` from the injected PWA config. Config.json write-back now includes `currentPwaConfig` in the merge chain.

### Tests

- Video duration tests unskipped (T4) — patched jsdom `HTMLMediaElement` prototype with writable `duration`/`currentTime`. 5 tests unskipped + 1 new test. Total: 1620 tests, 0 skipped.

## 0.7.1 (2026-03-19)

### Features

- **mDNS auto-discovery for sync** — sync leads advertise via `_xibo-sync._tcp` (bonjour-service); followers discover the lead's IP and port automatically via mDNS browse. Zero manual IP configuration needed for video walls.
- **`GET /system/lan-ip`** — proxy endpoint returns the machine's LAN IPv4 address, enabling Chromium kiosk to report its IP to the CMS (previously Electron-only).
- **`GET /system/discover-lead`** — proxy endpoint runs mDNS browse and returns the lead's host/port for a given sync group.
- **`POST /system/advertise-sync`** — runtime mDNS advertisement trigger, called by the PWA when sync config arrives from CMS.
- **CORE_EVENTS constants** — 28 event name constants shared between PlayerCore and platform layers, preventing silent typo bugs at the core/platform boundary.
- **Shared `openIDB` helper** — consolidated IndexedDB open boilerplate across 5 call sites into a single shared function in `@xiboplayer/utils`.

### Fixes

- **Follower relay URL always re-discovered** — followers no longer reuse stale persisted relay URLs; mDNS re-discovers the lead's IP on each collection cycle.
- **Bonjour named import** — fixed `TypeError: Bonjour is not a constructor` by using named import `{ Bonjour }`.
- **setup.html config save in Electron** — setup page now uses `electronAPI.setConfig` (via `window.parent`) instead of `POST /config` which hangs in Electron's session handler.

### Refactoring

- Replaced 86 lines of duplicated IndexedDB open boilerplate with shared `openIDB()` helper
- Replaced 35+ event string literals in main.ts with `CORE_EVENTS` constants

## 0.6.12 (2026-03-13)

### Features

- **XMDS file download caching** — XMDS signed URLs (`xmds.php?file=...`) now route through the cache-through proxy, eliminating CORS failures and enabling ContentStore caching for all XMDS content types (layouts, media, fonts, bundles)
- **Idempotent cache-through architecture** — both REST and XMDS transports converge on the same proxy mirror paths (`/player/api/v2/{layouts,media,dependencies}/...`), making the ContentStore transport-agnostic. Files cached via XMDS are served identically to REST-cached files
- **`X-Cms-Download-Url` header** — when the proxy receives this header on a cache miss, it fetches from the provided CMS URL instead of building a REST API path. Enables XMDS-only CMSes (without REST endpoints) to use the full cache-through pipeline

### Fixes

- **Layout XLF 500 errors on XMDS** — layout XLFs are now correctly rewritten to `/player/api/v2/layouts/{id}` (matching the renderer's lookup path) instead of `/media/file/{id}.xlf`
- **XMDS download CORS failures** — Service Worker intercepts cross-origin `xmds.php` URLs and rewrites them to local proxy paths before the browser attempts the fetch

## 0.6.4 (2026-03-06)

### Features

- **Cross-device multi-display sync** via WebSocket relay (`@xiboplayer/sync`)
- **Shell command execution** from CMS — remote commands via XMR
- **Per-CMS cache and config storage** — multiple CMS instances don't collide
- **Video controls** — press `v` to toggle native video controls (reaches into widget iframes)

### Fixes

- **FD leak** — close ReadStream file descriptors in serveFromStore and serveChunkedFile
- **V8 OOM** — reduce chunk download concurrency to prevent heap exhaustion on large files
- **Video duration** — use exact duration instead of Math.floor truncation
- **Timeline overlay** — wall-clock countdown with chained times, accurate image-only layouts
- **Layout render failure** — set status code 3 so CMS marks display as error
- **Geolocation** — cache result and skip browser API after first failure
- **Config gate** — fix per-CMS storage key isolation

### Refactoring

- **Canonical API path** — `PLAYER_API` default changed from `/api/v2/player` to `/player/api/v2`, matching CMS `.htaccess` routing. All hardcoded paths replaced with the `PLAYER_API` variable; single source of truth in `@xiboplayer/utils`
- **CmsClient interface** — formalized with conformance checks for REST/SOAP transports
- **Config consolidation** — add Config getters, fix relaxSslCerts leak
- **Rename** PlayerApiV2 → PlayerRestApi across all references
