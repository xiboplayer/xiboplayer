// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * XMDS SOAP transport client for Xibo CMS.
 *
 * Uses the traditional SOAP/XML endpoint (xmds.php) for full protocol
 * compatibility with all Xibo CMS versions.
 *
 * Protocol: https://github.com/linuxnow/xibo_players_docs
 */
import { createLogger, fetchWithRetry, PLAYER_API } from '@xiboplayer/utils';
import { enrichStatus } from './status-enrichment.js';
import { parseScheduleResponse } from './schedule-parser.js';

const log = createLogger('XMDS');

// Request parameters the XMDS WSDL declares as something other than xsd:string.
// PHP's SoapServer honours the xsi:type sent on the wire, so a base64Binary
// part tagged xsd:string is never decoded and the CMS stores the base64 text.
const SOAP_PARAM_TYPES = {
  screenShot: 'xsd:base64Binary',
};

export class XmdsClient {
  constructor(config) {
    this.config = config;
    this.schemaVersion = 5;
    this.retryOptions = config.retryOptions || { maxRetries: 2, baseDelayMs: 2000 };
  }

  // ─── SOAP transport helpers ─────────────────────────────────────

  /**
   * Build SOAP envelope for a given method and parameters
   */
  buildEnvelope(method, params) {
    const paramElements = Object.entries(params)
      .map(([key, value]) => {
        const escaped = String(value)
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;');
        const type = SOAP_PARAM_TYPES[key] || 'xsd:string';
        return `<${key} xsi:type="${type}">${escaped}</${key}>`;
      })
      .join('\n      ');

    return `<?xml version="1.0" encoding="UTF-8"?>
<soap:Envelope
    xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"
    xmlns:soapenc="http://schemas.xmlsoap.org/soap/encoding/"
    xmlns:tns="urn:xmds"
    xmlns:types="urn:xmds/encodedTypes"
    xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
    xmlns:xsd="http://www.w3.org/2001/XMLSchema">
  <soap:Body soap:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">
    <tns:${method}>
      ${paramElements}
    </tns:${method}>
  </soap:Body>
</soap:Envelope>`;
  }

  /**
   * Rewrite XMDS URL for local proxy.
   * If running inside a local wrapper (Electron, Chromium kiosk), use the
   * local proxy to avoid CORS.
   * Detection: preload.js exposes window.electronAPI.isElectron = true,
   * or fallback to checking localhost (any local wrapper port).
   */
  rewriteXmdsUrl(cmsUrl) {
    if (typeof window !== 'undefined' &&
        (window.electronAPI?.isElectron ||
         window.location.hostname === 'localhost')) {
      const encodedCmsUrl = encodeURIComponent(cmsUrl);
      return `/xmds-proxy?cms=${encodedCmsUrl}`;
    }

    return `${cmsUrl}/xmds.php`;
  }

  /**
   * Call XMDS SOAP method
   */
  async call(method, params = {}) {
    const xmdsUrl = this.rewriteXmdsUrl(this.config.cmsUrl);
    const url = `${xmdsUrl}${xmdsUrl.includes('?') ? '&' : '?'}v=${this.schemaVersion}&method=${method}`;
    const body = this.buildEnvelope(method, params);

    log.debug(`${method}`, params);
    log.debug(`URL: ${url}`);

    const response = await fetchWithRetry(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/xml; charset=utf-8'
      },
      body
    }, { ...this.retryOptions, isFinal: async (r) => await this._readFault(r) !== null });

    if (!response.ok) {
      const fault = await this._readFault(response);
      throw new Error(fault !== null
        ? `SOAP Fault: ${fault}`
        : `XMDS ${method} failed: ${response.status} ${response.statusText}`);
    }

    const xml = await response.text();
    return this.parseResponse(xml, method);
  }

  /**
   * Text of the SOAP fault in an error response, or null if it has none.
   * PHP sends faults with HTTP 500: they are the CMS's answer, not an outage.
   */
  async _readFault(response) {
    try {
      const xml = await response.clone().text();
      return this._findFault(new DOMParser().parseFromString(xml, 'text/xml'));
    } catch (_) {
      return null;
    }
  }

  /** Text of the SOAP fault in a document, or null */
  _findFault(doc) {
    // Handle namespace prefix like soap:Fault
    let fault = doc.querySelector('Fault');
    if (!fault) {
      fault = Array.from(doc.querySelectorAll('*')).find(
        el => el.localName === 'Fault' || el.tagName.endsWith(':Fault')
      );
    }
    if (!fault) return null;
    return fault.querySelector('faultstring')?.textContent
      || Array.from(fault.querySelectorAll('*')).find(el => el.localName === 'faultstring')?.textContent
      || 'Unknown SOAP fault';
  }

  /**
   * Parse SOAP response
   */
  parseResponse(xml, method) {
    const parser = new DOMParser();
    const doc = parser.parseFromString(xml, 'text/xml');

    const fault = this._findFault(doc);
    if (fault !== null) {
      throw new Error(`SOAP Fault: ${fault}`);
    }

    // Extract response element (handle namespace prefixes like ns1:MethodResponse)
    const responseTag = `${method}Response`;
    let responseEl = doc.querySelector(responseTag);
    if (!responseEl) {
      responseEl = Array.from(doc.querySelectorAll('*')).find(
        el => el.localName === responseTag || el.tagName.endsWith(':' + responseTag)
      );
    }

    if (!responseEl) {
      throw new Error(`No ${responseTag} element in SOAP response`);
    }

    const returnEl = responseEl.firstElementChild;
    if (!returnEl) {
      return null;
    }

    return returnEl.textContent;
  }

  // ─── Public API ─────────────────────────────────────────────────

  /**
   * RegisterDisplay - authenticate and get settings
   */
  async registerDisplay() {
    const os = `${navigator.platform} ${navigator.userAgent}`;

    const xml = await this.call('RegisterDisplay', {
      serverKey: this.config.cmsKey,
      hardwareKey: this.config.hardwareKey,
      displayName: this.config.displayName,
      clientType: this.config.clientType || 'linux',
      clientVersion: this.config.clientVersion || '0.1.0',
      clientCode: this.config.clientCode || '400',
      operatingSystem: os,
      macAddress: this.config.macAddress || 'n/a',
      xmrChannel: this.config.xmrChannel || '',
      xmrPubKey: this.config.xmrPubKey || '',
      licenceResult: 'licensed'
    });

    return this.parseRegisterDisplayResponse(xml);
  }

  /**
   * Parse RegisterDisplay XML response
   */
  parseRegisterDisplayResponse(xml) {
    const parser = new DOMParser();
    const doc = parser.parseFromString(xml, 'text/xml');

    const display = doc.querySelector('display');
    if (!display) {
      throw new Error('Invalid RegisterDisplay response: no <display> element');
    }

    const code = display.getAttribute('code');
    const message = display.getAttribute('message');

    if (code !== 'READY') {
      return { code, message, settings: null };
    }

    const settings = {};
    const tags = [];
    const commands = [];
    for (const child of display.children) {
      const name = child.tagName.toLowerCase();
      if (name === 'file') continue;
      if (name === 'commands') {
        // The CMS names each element after the command code:
        //   <commands><REBOOT><commandString/><validationString/></REBOOT></commands>
        // Older form: <commands><command code="REBOOT" commandString="reboot"/></commands>
        for (const cmdEl of child.children) {
          const field = (name) => Array.from(cmdEl.children).find(el => el.tagName === name)?.textContent
            ?? cmdEl.getAttribute(name) ?? '';
          commands.push({
            commandCode: cmdEl.getAttribute('code') || cmdEl.getAttribute('commandCode') || cmdEl.tagName,
            commandString: field('commandString'),
            validationString: field('validationString')
          });
        }
        continue;
      }
      if (name === 'tags') {
        // Parse <tags><tag><tagName/><tagValue/></tag>...</tags> into 'name|value'
        // (or 'name' without a value). Older form: <tag>text</tag>
        for (const tagEl of child.querySelectorAll('tag')) {
          const parts = Array.from(tagEl.children, el => el.textContent).filter(Boolean);
          const tag = parts.length > 0 ? parts.join('|') : tagEl.textContent;
          if (tag) tags.push(tag);
        }
        continue;
      }
      settings[child.tagName] = child.textContent;
    }

    const checkRf = display.getAttribute('checkRf') || '';
    const checkSchedule = display.getAttribute('checkSchedule') || '';

    // Extract display-level attributes from CMS (server time, status, version info)
    const displayAttrs = {
      date: display.getAttribute('date') || null,
      timezone: display.getAttribute('timezone') || null,
      status: display.getAttribute('status') || null,
      localDate: display.getAttribute('localDate') || null,
      version_instructions: display.getAttribute('version_instructions') || null,
    };

    // Extract sync group config if present (multi-display sync coordination)
    const syncGroupVal = settings.syncGroup || null;
    const syncConfig = syncGroupVal ? {
      syncGroup: syncGroupVal,
      syncPublisherPort: parseInt(settings.syncPublisherPort || '9590', 10),
      syncSwitchDelay: parseInt(settings.syncSwitchDelay || '750', 10),
      syncVideoPauseDelay: parseInt(settings.syncVideoPauseDelay || '100', 10),
      isLead: syncGroupVal === 'lead',
    } : null;

    return { code, message, settings, tags, commands, displayAttrs, checkRf, checkSchedule, syncConfig };
  }

  /**
   * RequiredFiles - get list of files to download
   */
  async requiredFiles() {
    const xml = await this.call('RequiredFiles', {
      serverKey: this.config.cmsKey,
      hardwareKey: this.config.hardwareKey
    });

    return this.parseRequiredFilesResponse(xml);
  }

  /**
   * Parse RequiredFiles XML response
   */
  parseRequiredFilesResponse(xml) {
    const parser = new DOMParser();
    const doc = parser.parseFromString(xml, 'text/xml');

    const files = [];
    for (const fileEl of doc.querySelectorAll('file')) {
      const file = {
        type: fileEl.getAttribute('type'),
        id: fileEl.getAttribute('id'),
        size: parseInt(fileEl.getAttribute('size') || '0'),
        md5: fileEl.getAttribute('md5'),
        download: fileEl.getAttribute('download'),
        path: fileEl.getAttribute('path'),
        saveAs: fileEl.getAttribute('saveAs') || null,
        fileType: fileEl.getAttribute('fileType') || null,
        code: fileEl.getAttribute('code'),
        layoutid: fileEl.getAttribute('layoutid'),
        regionid: fileEl.getAttribute('regionid'),
        mediaid: fileEl.getAttribute('mediaid'),
        updated: parseInt(fileEl.getAttribute('updated') || '0') // unix time of the widget data
      };

      // Rewrite XMDS download URLs to local proxy cache-through paths.
      // Store the original CMS URL so the proxy can fetch on cache miss.
      if (file.path && file.path.includes('xmds.php')) {
        file.cmsDownloadUrl = file.path;
        const xmdsType = file.fileType; // L=layout, M=media, P=resource
        if (xmdsType === 'L' || file.type === 'layout') {
          file.path = `${PLAYER_API}/layouts/${file.id}`;
        } else if (xmdsType === 'P') {
          file.path = `${PLAYER_API}/dependencies/${file.saveAs || file.id}`;
        } else {
          file.path = `${PLAYER_API}/media/file/${file.saveAs || file.id}`;
        }
      } else if (file.download === 'xmds' && file.path) {
        // SENDFILE_MODE is off on the CMS: the local proxy asks GetFile for it
        const { type, id, size, fileType } = file;
        file.cmsGetFile = encodeURIComponent(JSON.stringify({
          type, id, size, fileType: fileType || undefined, hardwareKey: this.config.hardwareKey,
        }));
        if (type === 'layout') {
          file.path = `${PLAYER_API}/layouts/${id}`;
        } else {
          file.saveAs = file.saveAs || file.path; // here "path" is the stored name
          file.path = `${PLAYER_API}/${type === 'dependency' ? 'dependencies' : 'media/file'}/${file.saveAs}`;
        }
      }

      files.push(file);
    }

    // Parse purge block — files CMS wants the player to delete
    const purgeItems = [];
    const purgeEl = doc.querySelector('purge');
    if (purgeEl) {
      for (const itemEl of purgeEl.querySelectorAll('item')) {
        purgeItems.push({
          id: itemEl.getAttribute('id'),
          storedAs: itemEl.getAttribute('storedAs')
        });
      }
    }

    return { files, purge: purgeItems };
  }

  /**
   * Schedule - get layout schedule
   */
  async schedule() {
    const xml = await this.call('Schedule', {
      serverKey: this.config.cmsKey,
      hardwareKey: this.config.hardwareKey
    });

    return parseScheduleResponse(xml);
  }

  /**
   * GetResource - get rendered widget HTML
   */
  async getResource(layoutId, regionId, mediaId) {
    const xml = await this.call('GetResource', {
      serverKey: this.config.cmsKey,
      hardwareKey: this.config.hardwareKey,
      layoutId: String(layoutId),
      regionId: String(regionId),
      mediaId: String(mediaId)
    });

    return xml;
  }

  /**
   * NotifyStatus - report current status
   * @param {Object} status - Status object with currentLayoutId, deviceName, etc.
   */
  async notifyStatus(status) {
    await enrichStatus(status);

    return await this.call('NotifyStatus', {
      serverKey: this.config.cmsKey,
      hardwareKey: this.config.hardwareKey,
      status: JSON.stringify(status)
    });
  }

  /**
   * MediaInventory - report downloaded files
   */
  async mediaInventory(inventoryXml) {
    return await this.call('MediaInventory', {
      serverKey: this.config.cmsKey,
      hardwareKey: this.config.hardwareKey,
      mediaInventory: inventoryXml
    });
  }

  /**
   * BlackList - report broken media to CMS
   * @param {string} mediaId - The media file ID
   * @param {string} type - File type ('media' or 'layout')
   * @param {string} reason - Reason for blacklisting
   * @returns {Promise<boolean>}
   */
  async blackList(mediaId, type, reason) {
    try {
      const xml = await this.call('BlackList', {
        serverKey: this.config.cmsKey,
        hardwareKey: this.config.hardwareKey,
        mediaId: String(mediaId),
        type: type || 'media',
        reason: reason || 'Failed to render'
      });
      log.info(`BlackListed ${type}/${mediaId}: ${reason}`);
      return xml === 'true';
    } catch (error) {
      log.warn('BlackList failed:', error);
      return false;
    }
  }

  /**
   * SubmitLog - submit player logs to CMS for remote debugging
   * @param {string} logXml - XML string containing log entries
   * @returns {Promise<boolean>} - true if logs were successfully submitted
   */
  async submitLog(logXml, hardwareKeyOverride = null) {
    const xml = await this.call('SubmitLog', {
      serverKey: this.config.cmsKey,
      hardwareKey: hardwareKeyOverride || this.config.hardwareKey,
      logXml: logXml
    });

    return xml === 'true';
  }

  /**
   * SubmitScreenShot - submit screenshot to CMS for display verification
   * @param {string} base64Image - Base64-encoded PNG image data
   * @returns {Promise<boolean>} - true if screenshot was successfully submitted
   */
  async submitScreenShot(base64Image) {
    const xml = await this.call('SubmitScreenShot', {
      serverKey: this.config.cmsKey,
      hardwareKey: this.config.hardwareKey,
      screenShot: base64Image
    });

    return xml === 'true';
  }

  /**
   * SubmitStats - submit proof of play statistics
   * @param {string} statsXml - XML-encoded stats string
   * @returns {Promise<boolean>} - true if stats were successfully submitted
   */
  /**
   * ReportFaults - submit fault data to CMS for dashboard alerts
   * @param {string} faultJson - JSON-encoded fault data
   * @returns {Promise<boolean>}
   */
  async reportFaults(faultJson) {
    return this.call('ReportFaults', {
      serverKey: this.config.cmsKey,
      hardwareKey: this.config.hardwareKey,
      fault: faultJson
    });
  }

  /**
   * GetWeather - get current weather data for schedule criteria
   * @returns {Promise<string>} Weather data XML from CMS
   */
  async getWeather() {
    return this.call('GetWeather', {
      serverKey: this.config.cmsKey,
      hardwareKey: this.config.hardwareKey
    });
  }

  async submitStats(statsXml, hardwareKeyOverride = null) {
    try {
      const xml = await this.call('SubmitStats', {
        serverKey: this.config.cmsKey,
        hardwareKey: hardwareKeyOverride || this.config.hardwareKey,
        statXml: statsXml
      });

      const success = xml === 'true';
      log.info(`SubmitStats result: ${success}`);
      return success;
    } catch (error) {
      log.error('SubmitStats failed:', error);
      throw error;
    }
  }
}
