/**
 * F12: el build E2E de verdad (el que `npm run test:e2e` acaba de compilar en
 * `dist/e2e-chrome`) lleva las marcas de build de prueba.
 *
 * Las pruebas unitarias comprueban las funciones que ponen las marcas y que
 * `package` las reconoce, pero con datos montados a mano: ninguna miraba el
 * resultado de un build real, así que `rollup.config.mjs` podía dejar de
 * marcar sin que nada fallara. Esta prueba no abre ningún navegador; va con
 * las e2e porque son las que compilan ese build.
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TEST_BUILD_MARKER_FILE, TEST_BUILD_NAME_TAG, buildDirName } from '../../scripts/build-targets.mjs';
import { collect, findNonProductionEvidence } from '../../scripts/package-lib.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const buildDir = resolve(root, 'dist', buildDirName('e2e', 'chrome'));

describe('el build E2E real lleva las marcas de build de prueba', () => {
  beforeAll(() => {
    if (!existsSync(resolve(buildDir, 'manifest.json'))) {
      throw new Error(`Falta el build de pruebas. Ejecuta: npm run build:e2e (esperado en ${buildDir})`);
    }
  });

  test('el nombre del manifiesto dice que es un build de prueba, y de qué tipo', () => {
    const manifest = JSON.parse(readFileSync(resolve(buildDir, 'manifest.json'), 'utf8'));
    expect(manifest.name).toContain(`[${TEST_BUILD_NAME_TAG}: E2E]`);
  });

  test('lleva el archivo de marca, con su tipo y su destino', () => {
    const marker = JSON.parse(readFileSync(resolve(buildDir, TEST_BUILD_MARKER_FILE), 'utf8'));
    expect(marker).toMatchObject({ marca: TEST_BUILD_NAME_TAG, tipo: 'e2e', destino: 'chrome' });
  });

  test('package lo rechazaría por cada marca, además de por el servidor local', () => {
    const problems = findNonProductionEvidence(collect(buildDir));
    expect(problems).toContain(`lleva la marca de build de prueba: existe ${TEST_BUILD_MARKER_FILE}`);
    expect(problems.filter((problem) => /marca de build de prueba en el nombre del manifiesto/.test(problem))).toHaveLength(1);
    expect(problems.some((problem) => /localhost/.test(problem))).toBe(true);
  });
});
