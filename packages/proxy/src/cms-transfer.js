// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas
import { unescapeXml } from './commands.js';

/**
 * The address of the CMS that this player should move to, from the CMS's answer
 * to a display registration, over SOAP (the XML of the display inside the XML
 * of the envelope) or REST (JSON). Windows profiles write it with a capital.
 * @param {string} text
 * @returns {string|null} Empty if the player should stay, null if this is not such an answer
 */
export function readNewCmsAddress(text) {
  if (/^\s*\{/.test(text)) {
    let display;
    try { ({ display } = JSON.parse(text)); } catch { return null; }
    if (!display || typeof display !== 'object') return null;
    const address = display.newCmsAddress ?? display.NewCmsAddress;
    return typeof address === 'string' ? address.trim() : ''; // an empty element arrives as []
  }
  if (!/RegisterDisplayResponse/.test(text)) return null;
  const [, , address = ''] = unescapeXml(text).match(/<([nN]ewCmsAddress)(?:\s[^>]*)?>([^<]*)<\/\1>/) ?? [];
  return unescapeXml(address).trim();
}
