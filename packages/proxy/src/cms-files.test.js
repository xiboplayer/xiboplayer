// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
// @vitest-environment node
//
// Which downloads bring the very file that their name in the store says.
import { describe, expect, it } from 'vitest';
import { isNamedCmsFile } from './cms-files.js';

const cmsUrl = 'https://cms.example/xibo';
const LAYOUT = 'player/api/v2/layouts/12';
const SCRIPT = 'player/api/v2/dependencies/dataSet_3.js';
const signature = 'X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Date=20261230&X-Amz-Expires=9&X-Amz-Signature=abc';
const link = (query, base = `${cmsUrl}/xmds.php`) => ({ cmsUrl, directUrl: `${base}?${query}&${signature}` });

describe('isNamedCmsFile', () => {
  it.each([
    ['a layout by its own address', LAYOUT, { cmsUrl }],
    ['a layout by the link of the CMS', LAYOUT, link('file=12.xlf&displayId=4&type=L&itemId=12')],
    ['a layout over GetFile', LAYOUT, { cmsUrl, soapFile: { type: 'layout', id: '12' } }],
    ['a script by its own address', SCRIPT, { cmsUrl }],
    ['a script by the link of the CMS', SCRIPT, link('file=dataSet_3.js&displayId=4&type=P&itemId=3&fileType=data_connector')],
    ['a script over GetDependency', SCRIPT, { cmsUrl, soapFile: { type: 'dependency', id: '3', fileType: 'data_connector' } }],
    ['a CMS address that ends in a slash', LAYOUT, { ...link('file=12.xlf&displayId=4&type=L&itemId=12'), cmsUrl: `${cmsUrl}/` }],
    ['a CMS address that ends in several slashes', LAYOUT, { ...link('file=12.xlf&displayId=4&type=L&itemId=12'), cmsUrl: `${cmsUrl}//` }],
  ])('accepts %s', (_name, key, request) => {
    expect(isNamedCmsFile(key, request)).toBe(true);
  });

  // A page chooses both the name and the address, so another file of the CMS
  // (one that somebody uploaded) must not pass for a layout
  it.each([
    ['another layout', 'file=13.xlf&displayId=4&type=L&itemId=13'],
    ['an uploaded file', 'file=12.txt&displayId=4&type=M&itemId=12'],
    ['a type given twice', 'file=12.txt&displayId=4&type=L&itemId=12&type=M'],
    ['a type that PHP reads as given twice', 'file=12.txt&displayId=4&type=L&itemId=12&%20type=M'],
    ['a type that is cut short', 'file=12.txt&displayId=4&type=L&itemId=12&type%00x=M'],
    ['a list', 'file=12.txt&displayId=4&type=L&itemId=12&itemId[]=5'],
    ['no type', 'file=12.txt&displayId=4&itemId=12'],
  ])('refuses the link of %s', (_name, query) => {
    expect(isNamedCmsFile(LAYOUT, link(query))).toBe(false);
  });

  it.each([
    ['another server', 'https://evil.example/xibo/xmds.php'],
    ['another page of the CMS', `${cmsUrl}/library/download/12/xmds.php`],
    ['another folder of that server', 'https://cms.example/xmds.php'],
  ])('refuses %s', (_name, base) => {
    expect(isNamedCmsFile(LAYOUT, link('file=12.xlf&displayId=4&type=L&itemId=12', base))).toBe(false);
  });

  it('refuses another file over GetFile, whatever the link says', () => {
    const request = link('file=12.xlf&displayId=4&type=L&itemId=12');
    expect(isNamedCmsFile(LAYOUT, { ...request, soapFile: { type: 'media', id: '12' } })).toBe(false);
    expect(isNamedCmsFile(LAYOUT, { ...request, soapFile: { type: 'layout', id: '13' } })).toBe(false);
    expect(isNamedCmsFile(SCRIPT, { cmsUrl, soapFile: { type: 'dependency', id: '3', fileType: 'asset' } })).toBe(false);
  });

  it('refuses names of other files, and addresses that cannot be read', () => {
    for (const key of ['player/api/v2/media/file/12.xlf', 'player/api/v2/layouts/x', 'layouts/12/../13', 'player/api/v2/dependencies/a.js']) {
      expect(isNamedCmsFile(key, { cmsUrl })).toBe(false);
    }
    expect(isNamedCmsFile(LAYOUT, { cmsUrl, directUrl: 'nonsense' })).toBe(false);
  });
});
