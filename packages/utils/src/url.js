// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>

/**
 * A URL or path without the slashes at its end.
 * Takes the same time per character whatever the text, unlike /\/+$/.
 * @param {string} url
 * @returns {string}
 */
export function withoutTrailingSlashes(url) {
  let end = url.length;
  while (end > 0 && url[end - 1] === '/') end--;
  return url.slice(0, end);
}

/**
 * Settings whose CMS address has no slash at its end: paths are added to it.
 * @template {{ cmsUrl?: string }} T
 * @param {T} settings
 * @returns {T} the same object when there is nothing to change
 */
export function withPlainCmsUrl(settings) {
  const cmsUrl = settings?.cmsUrl;
  return typeof cmsUrl === 'string' && cmsUrl.endsWith('/')
    ? { ...settings, cmsUrl: withoutTrailingSlashes(cmsUrl) }
    : settings;
}
