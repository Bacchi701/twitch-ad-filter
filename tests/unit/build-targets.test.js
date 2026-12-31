/**
 * F12: los builds que no son de producción no pueden pisar `dist/chrome` ni
 * `dist/firefox`, que es lo que se carga en el navegador de diario y lo que se
 * empaqueta. Cada tipo de build tiene su carpeta y los de prueba llevan una
 * marca reconocible.
 */

import { spawnSync } from 'node:child_process';
import { dirname, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BETA_NAME_TAG,
  PRODUCTION_DIRS,
  TEST_BUILD_DIRS,
  TEST_BUILD_MARKER_FILE,
  TEST_BUILD_NAME_TAG,
  buildDirName,
  markManifest,
  resolveBuild,
  testBuildMarker,
} from '../../scripts/build-targets.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

describe('resolveBuild: a qué carpeta va cada build', () => {
  test.each([
    [{}, 'production', 'chrome', 'chrome'],
    [{ TARGET: 'firefox' }, 'production', 'firefox', 'firefox'],
    [{ E2E: '1' }, 'e2e', 'chrome', 'e2e-chrome'],
    [{ E2E: '1', TARGET: 'firefox' }, 'e2e', 'firefox', 'e2e-firefox'],
    [{ DEBUG: '1' }, 'debug', 'chrome', 'debug-chrome'],
    [{ DEBUG: '1', TARGET: 'firefox' }, 'debug', 'firefox', 'debug-firefox'],
    // E2E con logs de depuración sigue siendo un build E2E.
    [{ E2E: '1', DEBUG: '1' }, 'e2e', 'chrome', 'e2e-chrome'],
    [{ BETA: '1' }, 'beta', 'chrome', 'beta-chrome'],
    [{ BETA: '1', TARGET: 'firefox' }, 'beta', 'firefox', 'beta-firefox'],
    // Una bandera de prueba manda sobre BETA.
    [{ BETA: '1', DEBUG: '1' }, 'debug', 'chrome', 'debug-chrome'],
    [{ BETA: '1', E2E: '1' }, 'e2e', 'chrome', 'e2e-chrome'],
    // Un destino desconocido no inventa carpetas: cae en chrome, como antes.
    [{ TARGET: '../fuera' }, 'production', 'chrome', 'chrome'],
  ])('%j → %s en dist/%s', (env, kind, target, dirName) => {
    const build = resolveBuild(env);
    expect(build).toMatchObject({ kind, target, dirName });
    expect(build.production).toBe(kind === 'production');
  });

  test('solo el build sin E2E ni DEBUG escribe en las carpetas de producción', () => {
    expect(PRODUCTION_DIRS).toEqual(['chrome', 'firefox']);
    for (const env of [{ E2E: '1' }, { DEBUG: '1' }, { E2E: '1', DEBUG: '1' }, { BETA: '1' }]) {
      for (const TARGET of ['chrome', 'firefox']) {
        expect(PRODUCTION_DIRS).not.toContain(resolveBuild({ ...env, TARGET }).dirName);
      }
    }
  });

  test('conserva las banderas que usa el resto del build', () => {
    expect(resolveBuild({})).toMatchObject({ debug: false, e2e: false });
    expect(resolveBuild({ DEBUG: '1' })).toMatchObject({ debug: true, e2e: false });
    expect(resolveBuild({ E2E: '1' })).toMatchObject({ debug: false, e2e: true });
    expect(resolveBuild({ E2E: '1', DEBUG: '1' })).toMatchObject({ debug: true, e2e: true });
    // Solo el valor exacto «1» activa una bandera.
    expect(resolveBuild({ DEBUG: 'true', E2E: '0' })).toMatchObject({ kind: 'production' });
  });

  test('las carpetas de evaluación y de comparación quedan reservadas', () => {
    expect(buildDirName('eval', 'chrome')).toBe('eval-chrome');
    expect(buildDirName('ab', 'chrome')).toBe('ab-chrome');
    expect(TEST_BUILD_DIRS).toEqual(
      expect.arrayContaining(['e2e-chrome', 'e2e-firefox', 'debug-chrome', 'debug-firefox', 'eval-chrome', 'ab-chrome']),
    );
    for (const dir of TEST_BUILD_DIRS) expect(PRODUCTION_DIRS).not.toContain(dir);
  });

  test('rechaza tipos y destinos que no existen', () => {
    expect(() => buildDirName('otro', 'chrome')).toThrow(/tipo de build/i);
    expect(() => buildDirName('e2e', 'safari')).toThrow(/destino/i);
  });
});

describe('marca de los builds de prueba', () => {
  const manifest = () => ({ name: 'Twitch HLS Ad Filter', version: '1.0.0' });

  test('el build de producción no lleva ninguna marca', () => {
    const build = resolveBuild({});
    expect(markManifest(manifest(), build)).toEqual(manifest());
    expect(testBuildMarker(build)).toBeNull();
  });

  test.each([
    [{ E2E: '1' }, 'E2E'],
    [{ DEBUG: '1' }, 'DEBUG'],
  ])('%j: el nombre y el archivo de marca dicen qué build es', (env, label) => {
    const build = resolveBuild(env);
    const marked = markManifest(manifest(), build);
    expect(marked.name).toBe(`Twitch HLS Ad Filter [${TEST_BUILD_NAME_TAG}: ${label}]`);
    expect(marked.version).toBe('1.0.0');

    const marker = testBuildMarker(build);
    expect(marker).toMatchObject({ marca: TEST_BUILD_NAME_TAG, tipo: build.kind, destino: 'chrome' });
    expect(TEST_BUILD_MARKER_FILE).toBe('BUILD-DE-PRUEBA.json');
  });

  test('la beta es código de producción con otro nombre y sin archivo de marca', () => {
    const build = resolveBuild({ BETA: '1' });
    expect(build).toMatchObject({ debug: false, e2e: false, production: false });
    expect(markManifest(manifest(), build)).toEqual({
      name: `Twitch HLS Ad Filter ${BETA_NAME_TAG}`,
      version: '1.0.0',
      version_name: '1.0.0 beta',
    });
    expect(testBuildMarker(build)).toBeNull();
  });

  test('no muta el manifiesto que recibe', () => {
    const original = manifest();
    markManifest(original, resolveBuild({ E2E: '1' }));
    expect(original).toEqual(manifest());
  });

  test('el nombre del build E2E sigue conteniendo «E2E»', () => {
    // La auditoría heredada (tests/security/audit.mjs, protegida) solo tolera
    // el permiso de localhost si el nombre del manifiesto contiene «E2E».
    expect(markManifest(manifest(), resolveBuild({ E2E: '1' })).name).toContain('E2E');
  });
});

describe('rollup.config.mjs usa esas carpetas', () => {
  /**
   * Carga la configuración real con un entorno dado (sin compilar nada) y
   * devuelve las carpetas de `dist/` a las que escribiría.
   * @param {Record<string,string>} env
   * @returns {string[]}
   */
  function outputDirs(env) {
    const code =
      "import('./rollup.config.mjs').then((m) => console.log(JSON.stringify(m.default.map((c) => c.output.file))))";
    const clean = { ...process.env, NODE_OPTIONS: '' };
    for (const key of ['DEBUG', 'E2E', 'TARGET', 'BETA']) delete clean[key];
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
      cwd: root,
      encoding: 'utf8',
      env: { ...clean, ...env },
    });
    if (result.status !== 0) throw new Error(result.stderr);
    const dirs = new Set();
    for (const file of JSON.parse(result.stdout)) {
      const parts = relative(root, file).split(sep);
      if (parts[0] === 'dist') dirs.add(parts[1]);
    }
    return [...dirs];
  }

  test.each([
    [{}, ['chrome']],
    [{ TARGET: 'firefox' }, ['firefox']],
    [{ E2E: '1' }, ['e2e-chrome']],
    [{ DEBUG: '1' }, ['debug-chrome']],
    [{ DEBUG: '1', TARGET: 'firefox' }, ['debug-firefox']],
    [{ E2E: '1', DEBUG: '1' }, ['e2e-chrome']],
    [{ BETA: '1' }, ['beta-chrome']],
    [{ BETA: '1', TARGET: 'firefox' }, ['beta-firefox']],
  ])('%j escribe solo en dist/%s', (env, expected) => {
    expect(outputDirs(env)).toEqual(expected);
  }, 30000);
});
