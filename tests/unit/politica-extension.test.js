/**
 * Política de la extensión,
 * sobre los manifiestos y el código fuente:
 *
 *  - solo `https://` y solo los permisos justificados en el README;
 *  - sin `externally_connectable`, `web_accessible_resources`,
 *    `onMessageExternal` ni `onConnectExternal`;
 *  - nada viaja por `window.postMessage` salvo el canal de control del puente
 *    (configuración, métricas y diagnóstico van por puertos privados).
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SRC = join(root, 'src');

/** @param {string} dir @returns {string[]} */
const walk = (dir) => readdirSync(dir).flatMap((n) => (statSync(join(dir, n)).isDirectory() ? walk(join(dir, n)) : [join(dir, n)]));
const sources = walk(SRC).filter((f) => f.endsWith('.js'));
/** Código sin comentarios de línea ni de bloque (los que documentan estas reglas no cuentan). */
const code = (f) => readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

describe.each(['chrome', 'firefox'])('manifiesto de %s', (target) => {
  const manifest = JSON.parse(readFileSync(join(SRC, `manifest.${target}.json`), 'utf8'));
  const patterns = [...(manifest.host_permissions || []), ...manifest.content_scripts.flatMap((c) => c.matches)];

  test('solo https', () => {
    expect(patterns.length).toBeGreaterThan(0);
    for (const p of patterns) expect(p).toMatch(/^https:\/\//);
  });

  test('solo los permisos justificados', () => {
    expect(manifest.permissions).toEqual(['storage', 'declarativeNetRequest']);
  });

  test('sin conexiones externas ni recursos accesibles desde la web', () => {
    expect(manifest.externally_connectable).toBeUndefined();
    expect(manifest.web_accessible_resources).toBeUndefined();
  });

  test('el mundo MAIN se inyecta antes que el puente (el canal de control depende de ello)', () => {
    expect(manifest.content_scripts.map((c) => c.world)).toEqual(['MAIN', 'ISOLATED']);
  });
});

test('ningún módulo escucha mensajes de otras extensiones o webs', () => {
  for (const f of sources) {
    expect([relative(root, f), /onMessageExternal|onConnectExternal/.test(code(f))]).toEqual([relative(root, f), false]);
  }
});

test('solo el canal de control pasa por window.postMessage', () => {
  const uses = sources.flatMap((f) => (code(f).match(/window\.postMessage\(/g) || []).map(() => relative(root, f)));
  expect(uses).toEqual([join('src', 'content', 'bridge.js')]);
  expect(code(join(SRC, 'content', 'bridge.js'))).toMatch(/window\.postMessage\(\{ \[CONTROL_MSG\]: true \}, location\.origin, \[control\.port2\]\)/);
});
