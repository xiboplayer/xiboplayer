// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * Layouts and data connector scripts say what the local server may do for a
 * page: which commands to send, which servers to ask. So it has to know that
 * they are what the CMS holds under that name.
 *
 * The page that asks for a download chooses its name in the store and the
 * address. Both must mean the same file: with "a file of the CMS" alone, any
 * text that somebody uploaded there could be stored as a layout.
 */

import { withoutTrailingSlashes } from '@xiboplayer/utils';

const KINDS = [
  { name: /^player\/api\/v2\/layouts\/(\d+)$/, link: { type: 'L' }, soap: { type: 'layout' } },
  {
    name: /^player\/api\/v2\/dependencies\/dataSet_(\d+)\.js$/,
    link: { type: 'P', fileType: 'data_connector' },
    soap: { type: 'dependency', fileType: 'data_connector' },
  },
];

const LINK_PARAMETER = /^(file|displayId|type|itemId|fileType|X-Amz-[A-Za-z]+)$/;

const matches = (wanted, given) => Object.entries(wanted).every(([name, value]) => String(given[name]) === value);

/** Read a download link of the CMS: null if it is not exactly like those it makes. */
function readLink(directUrl, cmsUrl) {
  if (!URL.canParse(directUrl) || !URL.canParse(cmsUrl)) return null;
  const url = new URL(directUrl);
  const xmds = new URL(`${withoutTrailingSlashes(cmsUrl)}/xmds.php`);
  if (url.origin !== xmds.origin || url.pathname !== xmds.pathname) return null;
  // The CMS takes the last of two equal names, and reads some other names as
  // equal (" type"): only known names, each of them once
  const names = [...url.searchParams.keys()];
  if (new Set(names).size !== names.length || !names.every((name) => LINK_PARAMETER.test(name))) return null;
  return Object.fromEntries(url.searchParams);
}

/**
 * Does this download bring the layout or data connector script that its name in the store says?
 * @param {string} storeKey
 * @param {{ cmsUrl: string, directUrl?: string, soapFile?: { type: string, id: string, fileType?: string }|null }} request
 *   With neither directUrl nor soapFile, the CMS is asked for the name itself.
 * @returns {boolean} false for all other files
 */
export function isNamedCmsFile(storeKey, { cmsUrl, directUrl, soapFile }) {
  for (const { name, link, soap } of KINDS) {
    const id = storeKey.match(name)?.[1];
    if (!id) continue;
    if (soapFile) return matches({ ...soap, id }, soapFile);
    if (!directUrl) return true;
    const given = readLink(directUrl, cmsUrl);
    return given !== null && matches({ ...link, itemId: id }, given);
  }
  return false;
}
