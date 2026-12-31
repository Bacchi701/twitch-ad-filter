#!/usr/bin/env node
/**
 * Empaqueta `dist/chrome` y `dist/firefox` en un ZIP listo para subir a Chrome
 * Web Store o addons.mozilla.org.
 *
 * Solo empaqueta builds de producción: si en alguna de las dos carpetas hay un
 * build de prueba (o algo que lo parezca), no escribe ningún ZIP y termina con
 * código 1. La lógica y sus motivos están en `scripts/package-lib.mjs`.
 */

import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { packageBuilds } from './package-lib.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const version = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')).version;

const result = packageBuilds({
  distDir: resolve(root, 'dist'),
  version,
  log: (message) => console.log(message),
  warn: (message) => console.warn(message),
});

if (!result.ok) process.exit(1);
