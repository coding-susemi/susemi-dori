// Evidence artifact naming and JSON writing for Discord receive runs.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DEFAULTS } from './receive-session.mjs';

export function timestampForFile(date = new Date()) {
  return date.toISOString().replace(/[:.]/g, '-');
}

export function writeJsonFile(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  const text = JSON.stringify(value, (_key, item) => (typeof item === 'bigint' ? item.toString() : item), 2);
  writeFileSync(path, `${text}\n`, 'utf8');
  return path;
}

export function jsonPathFor(outPath, name) {
  return outPath ?? resolve(DEFAULTS.outDir, `${name}-${timestampForFile()}.json`);
}

export function baseDirFor(outPath) {
  return outPath ? dirname(outPath) : DEFAULTS.outDir;
}
