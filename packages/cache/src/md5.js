// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
import SparkMD5 from 'spark-md5';

/**
 * MD5 of a file, to compare with the one the CMS sends.
 * @param {ArrayBuffer} content
 * @returns {string} hexadecimal
 */
export function md5Hex(content) {
  return SparkMD5.ArrayBuffer.hash(content);
}
