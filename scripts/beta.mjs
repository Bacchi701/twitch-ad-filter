#!/usr/bin/env node
/**
 * Copia la beta ya compilada (`dist/beta-chrome` y `dist/beta-firefox`) a
 * `beta/chrome` y `beta/firefox`, que es lo que se carga en el navegador de diario.
 *
 * Va en una carpeta aparte de `dist/` para que ningún build ni limpieza de
 * `dist/` cambie la beta mientras la está probando: solo `npm run beta` la
 * reescribe. Al final imprime una huella SHA-256 de cada carpeta (rutas
 * relativas y contenido, en orden), para comprobar después que sigue intacta.
 */

import { createHash } from 'node:crypto';
import { cpSync, existsSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDirName } from './build-targets.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** @param {string} dir @returns {string[]} */
function files(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : [path];
  });
}

/** @param {string} dir */
export function folderFingerprint(dir) {
  const hash = createHash('sha256');
  for (const file of files(dir).map((f) => relative(dir, f).split(sep).join('/')).sort()) {
    hash.update(`${file}\0`);
    hash.update(createHash('sha256').update(readFileSync(join(dir, file))).digest());
  }
  return hash.digest('hex');
}

for (const target of ['chrome', 'firefox']) {
  const from = resolve(root, 'dist', buildDirName('beta', target));
  const to = resolve(root, 'beta', target);
  if (!existsSync(resolve(from, 'manifest.json'))) {
    console.error(`Falta ${relative(root, from)}: compila antes la beta (npm run beta).`);
    process.exit(1);
  }
  rmSync(to, { recursive: true, force: true });
  cpSync(from, to, { recursive: true });
  console.log(`${relative(root, to)}  sha256 ${folderFingerprint(to)}`);
}
