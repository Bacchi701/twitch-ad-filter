/**
 * El payload del worker tal y como lo compila `rollup.config.mjs`, generado
 * en memoria (no escribe en `dist/` ni en `build/`).
 *
 *  - Producción no lleva el origen del servidor simulado: la lista blanca de
 *    hosts de las listas alternativas solo se abre en el build E2E.
 *  - El worker ya no lleva la señal alternativa heredada (`backup-source.js`,
 *    con sus tipos `thunderdome` y `picture-by-picture`) ni su precalentamiento
 *    con `setInterval` cada 1,8 s (F4, H-11): solo queda el volcado de métricas.
 */

import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

/**
 * @param {Record<string,string>} env
 * @returns {string} El código del payload.
 */
function payloadCode(env) {
  // Sin `--input-type`: los hilos del minificador heredan las opciones de Node
  // y con esa no arrancan. `import()` dinámico funciona igual en CommonJS.
  const code = [
    '(async () => {',
    "const { rollup } = await import('rollup');",
    "const cfg = (await import('./rollup.config.mjs')).default[0];",
    'const bundle = await rollup(cfg);',
    'const { output } = await bundle.generate(cfg.output);',
    'await bundle.close();',
    'process.stdout.write(output[0].code);',
    '})().catch((e) => { console.error(e); process.exit(1); });',
  ].join(' ');
  const clean = { ...process.env, NODE_OPTIONS: '' };
  for (const key of ['DEBUG', 'E2E', 'TARGET']) delete clean[key];
  const result = spawnSync(process.execPath, ['-e', code], {
    cwd: root,
    encoding: 'utf8',
    env: { ...clean, ...env },
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.status !== 0) throw new Error(result.stderr);
  return result.stdout;
}

let production;
let e2e;

beforeAll(() => {
  production = payloadCode({});
  e2e = payloadCode({ E2E: '1' });
}, 120000);

test('el build E2E sí lleva el origen del servidor simulado (control)', () => {
  expect(e2e.includes('http://localhost:8899')).toBe(true);
});

test('el de producción no lleva el servidor simulado ni ningún host local', () => {
  expect(production.length).toBeGreaterThan(1000);
  // Aserciones booleanas: el mensaje de fallo no vuelca el bundle entero.
  expect(/localhost|127\.0\.0\.1|8899/.test(production)).toBe(false);
  expect(production.includes('https://usher.ttvnw.net')).toBe(true);
  expect(production.includes('https://gql.twitch.tv/gql')).toBe(true);
});

test('el worker ya no lleva la señal alternativa heredada', () => {
  expect(/thunderdome|picture-by-picture/.test(production)).toBe(false);
});

test('el payload del worker no lleva el token del canal de control', () => {
  expect(production.includes(':control:')).toBe(false);
});

test('el único setInterval del worker es el volcado de métricas', () => {
  // Una sola captura nativa (la que usa el volcado, desde el incremento 10) y
  // ninguna llamada directa más. Las claves `setInterval:` de las dependencias
  // no cuentan: el minificador no renombra propiedades.
  expect(production.match(/self\.setInterval\b/g) || []).toHaveLength(1);
  expect(production.match(/\bsetInterval\(/g) || []).toEqual([]);
});
