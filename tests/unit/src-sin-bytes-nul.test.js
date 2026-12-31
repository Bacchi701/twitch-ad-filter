/**
 * Ningún archivo de texto de `src/` puede llevar un byte NUL crudo.
 *
 * `src/worker/payload.js` tenía uno dentro de un literal (el centinela de
 * `UNKNOWN_CHANNEL`). Es JavaScript válido, pero Git, los editores y las
 * herramientas de búsqueda tratan el archivo como binario: sin diffs, sin
 * `grep` y con riesgo de que un editor lo estropee al guardarlo. La secuencia
 * de escape (barra invertida seguida de un cero) produce exactamente la misma
 * cadena.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** Formatos binarios de verdad: en ellos un byte 0 es normal. */
const BINARY = new Set(['.png']);

/**
 * @param {string} dir
 * @returns {string[]}
 */
function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

describe('src/ sin bytes NUL crudos', () => {
  const files = walk(join(root, 'src')).filter((file) => !BINARY.has(extname(file).toLowerCase()));

  test('hay archivos de texto que revisar', () => {
    expect(files.length).toBeGreaterThanOrEqual(15);
  });

  test('ningún archivo de texto contiene un byte 0', () => {
    const offenders = [];
    for (const file of files) {
      const at = readFileSync(file).indexOf(0);
      if (at !== -1) offenders.push(`${relative(root, file).split(sep).join('/')} (byte ${at})`);
    }
    expect(offenders).toEqual([]);
  });

  test('el worker ya no usa el centinela de canal desconocido', () => {
    // Era la clave del estado heredado para listas sin canal (empezaba por
    // NUL). Con el núcleo, una lista que no está en ninguna
    // maestra es una «variante desconocida»: no se toca y se cuenta.
    // Si el centinela volviera, que vuelva sin byte NUL crudo (prueba de arriba).
    for (const file of ['payload.js', 'filter.js']) {
      const source = readFileSync(join(root, 'src', 'worker', file), 'utf8');
      expect(source.includes('UNKNOWN_CHANNEL')).toBe(false);
    }
  });
});
