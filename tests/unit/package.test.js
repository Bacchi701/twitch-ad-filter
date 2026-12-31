/**
 * F12: `npm run package` solo empaqueta builds de producción.
 *
 * Tiene que negarse si lo que hay en `dist/chrome` o `dist/firefox` es un
 * build de prueba o lo parece: aparece `localhost`, lleva la marca de build de
 * prueba, trae mapas de fuente o el manifiesto usa un esquema que no es https.
 * Las pruebas montan carpetas `dist/` de mentira en un directorio temporal.
 */

import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';
import {
  LEGACY_WILDCARD_PATTERNS,
  findNonProductionEvidence,
  manifestSchemeIssues,
  packageBuilds,
} from '../../scripts/package-lib.mjs';
import {
  TEST_BUILD_MARKER_FILE,
  markManifest,
  resolveBuild,
  testBuildMarker,
} from '../../scripts/build-targets.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const readManifest = (target) => JSON.parse(readFileSync(join(root, 'src', `manifest.${target}.json`), 'utf8'));

// Las cadenas «delatoras» se montan en tiempo de ejecución para que este
// archivo no dé positivo si algún día se revisa a sí mismo.
const LOCAL = ['local', 'host'].join('');
const MAP_COMMENT = `//# ${['source', 'Mapping', 'URL'].join('')}=data:application/json;base64,e30=`;

/** @type {string} */ let tmp;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'ttvab-package-'));
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

/**
 * Monta en `tmp/dist/<dir>` algo con la forma de un build de producción.
 * @param {string} dir
 * @param {'chrome'|'firefox'} [target]
 * @returns {string} Ruta de la carpeta.
 */
function makeBuild(dir, target = 'chrome') {
  const out = join(tmp, 'dist', dir);
  mkdirSync(join(out, 'content'), { recursive: true });
  mkdirSync(join(out, 'ui'), { recursive: true });
  mkdirSync(join(out, 'icons'), { recursive: true });
  writeFileSync(join(out, 'manifest.json'), JSON.stringify(readManifest(target), null, 2));
  writeFileSync(join(out, 'content', 'injector.js'), '(()=>{const e="https://gql.twitch.tv/gql";self.x=e})();\n');
  writeFileSync(join(out, 'ui', 'popup.html'), '<!doctype html><title>x</title>\n');
  cpSync(join(root, 'src', 'icons', 'icon-16.png'), join(out, 'icons', 'icon-16.png'));
  return out;
}

/** Empaqueta `tmp/dist` sin escribir nada en la consola. */
function run() {
  const messages = [];
  const result = packageBuilds({
    distDir: join(tmp, 'dist'),
    version: '9.9.9',
    log: (m) => messages.push(m),
    warn: (m) => messages.push(m),
  });
  return { ...result, messages };
}

const zips = () => readdirSync(join(tmp, 'dist')).filter((name) => name.endsWith('.zip'));

/**
 * Nombres y contenidos de un ZIP (lector mínimo del directorio central).
 * @param {string} file
 * @returns {Map<string, Buffer>}
 */
function readZip(file) {
  const buf = readFileSync(file);
  const entries = new Map();
  let at = buf.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  while (at !== -1 && buf.readUInt32LE(at) === 0x02014b50) {
    const compressedSize = buf.readUInt32LE(at + 20);
    const nameLength = buf.readUInt16LE(at + 28);
    const localOffset = buf.readUInt32LE(at + 42);
    const name = buf.subarray(at + 46, at + 46 + nameLength).toString('utf8');
    const localNameLength = buf.readUInt16LE(localOffset + 26);
    const dataStart = localOffset + 30 + localNameLength;
    entries.set(name, inflateRawSync(buf.subarray(dataStart, dataStart + compressedSize)));
    at += 46 + nameLength;
  }
  return entries;
}

describe('package: build de producción', () => {
  test('empaqueta chrome y firefox y el ZIP contiene el build tal cual', () => {
    const chrome = makeBuild('chrome');
    makeBuild('firefox', 'firefox');

    const result = run();
    expect(result.ok).toBe(true);
    expect(result.packaged.map((p) => p.target)).toEqual(['chrome', 'firefox']);
    expect(zips().sort()).toEqual(['twitch-hls-adfilter-chrome-9.9.9.zip', 'twitch-hls-adfilter-firefox-9.9.9.zip']);

    const entries = readZip(join(tmp, 'dist', 'twitch-hls-adfilter-chrome-9.9.9.zip'));
    expect([...entries.keys()].sort()).toEqual([
      'content/injector.js',
      'icons/icon-16.png',
      'manifest.json',
      'ui/popup.html',
    ]);
    expect(entries.get('manifest.json').equals(readFileSync(join(chrome, 'manifest.json')))).toBe(true);
    expect(entries.get('icons/icon-16.png').equals(readFileSync(join(chrome, 'icons', 'icon-16.png')))).toBe(true);
  });

  test('si falta un destino lo omite, y sin ninguno falla', () => {
    makeBuild('chrome');
    const one = run();
    expect(one.ok).toBe(true);
    expect(one.packaged.map((p) => p.target)).toEqual(['chrome']);
    expect(one.skipped).toEqual(['firefox']);

    rmSync(join(tmp, 'dist'), { recursive: true, force: true });
    mkdirSync(join(tmp, 'dist'));
    const none = run();
    expect(none.ok).toBe(false);
    expect(zips()).toEqual([]);
  });

  test('no mete en el ZIP la carpeta _metadata que Chrome escribe al cargar la extensión', () => {
    const chrome = makeBuild('chrome');
    mkdirSync(join(chrome, '_metadata', 'generated_indexed_rulesets'), { recursive: true });
    writeFileSync(join(chrome, '_metadata', 'generated_indexed_rulesets', '_ruleset1'), Buffer.from([1, 2, 3]));

    expect(run().ok).toBe(true);
    const names = [...readZip(join(tmp, 'dist', 'twitch-hls-adfilter-chrome-9.9.9.zip')).keys()];
    expect(names.some((name) => name.startsWith('_metadata'))).toBe(false);
    expect(names).toContain('manifest.json');
  });
});

describe('package: se niega con un build que no es de producción', () => {
  /**
   * @param {(dir:string)=>void} spoil  Estropea el build de chrome.
   * @param {RegExp} reason
   */
  function expectRefusal(spoil, reason) {
    const chrome = makeBuild('chrome');
    makeBuild('firefox', 'firefox');
    spoil(chrome);

    const result = run();
    expect(result.ok).toBe(false);
    expect(result.problems).toHaveLength(1);
    expect(result.problems[0].target).toBe('chrome');
    expect(result.problems[0].problems.join('\n')).toMatch(reason);
    // Ni siquiera se empaqueta el otro destino: o todo es producción o nada.
    expect(zips()).toEqual([]);
    expect(result.packaged).toEqual([]);
  }

  test('aparece localhost en el código', () => {
    expectRefusal((dir) => {
      writeFileSync(join(dir, 'content', 'injector.js'), `(()=>{self.x="http://${LOCAL}:8899/gql"})();\n`);
    }, /localhost.*content\/injector\.js/);
  });

  test('aparece localhost en el manifiesto', () => {
    expectRefusal((dir) => {
      const manifest = readManifest('chrome');
      manifest.host_permissions.push(`https://${LOCAL}/*`);
      writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest));
    }, /localhost.*manifest\.json/);
  });

  test('aparece una dirección de bucle local', () => {
    expectRefusal((dir) => {
      writeFileSync(join(dir, 'content', 'injector.js'), `(()=>{self.x="https://${[127, 0, 0, 1].join('.')}:8899/"})();\n`);
    }, /bucle local.*content\/injector\.js/);
  });

  test('lleva el archivo de marca de build de prueba', () => {
    // Con un contenido neutro, para que el motivo sea el archivo en sí y no
    // lo que lleva dentro (que dispara otra regla, la de la prueba siguiente).
    expectRefusal((dir) => {
      writeFileSync(join(dir, TEST_BUILD_MARKER_FILE), '{}');
    }, /^lleva la marca de build de prueba: existe BUILD-DE-PRUEBA\.json$/);
  });

  test('la marca de build de prueba aparece dentro de otro archivo', () => {
    expectRefusal((dir) => {
      const marker = JSON.stringify(testBuildMarker(resolveBuild({ DEBUG: '1' })));
      writeFileSync(join(dir, 'ui', 'nota.json'), marker);
    }, /^lleva la marca de build de prueba dentro de ui\/nota\.json$/);
  });

  test('al negarse no deja en pie un ZIP anterior de la misma versión', () => {
    // El caso de F12: un `package` anterior (o el antiguo, que no comprobaba
    // nada) dejó un ZIP con el nombre definitivo. Si ahora se niega y dice
    // «no se ha escrito ningún ZIP», ese archivo no puede seguir ahí.
    const chrome = makeBuild('chrome');
    makeBuild('firefox', 'firefox');
    expect(run().ok).toBe(true);
    expect(zips()).toHaveLength(2);
    // Un ZIP de otra versión no es asunto de esta ejecución.
    writeFileSync(join(tmp, 'dist', 'twitch-hls-adfilter-chrome-1.0.0.zip'), 'otra versión');

    writeFileSync(join(chrome, TEST_BUILD_MARKER_FILE), '{}');
    const result = run();
    expect(result.ok).toBe(false);
    expect(zips()).toEqual(['twitch-hls-adfilter-chrome-1.0.0.zip']);
    expect(result.removed.map((file) => file.replaceAll('\\', '/').split('/').pop()).sort()).toEqual([
      'twitch-hls-adfilter-chrome-9.9.9.zip',
      'twitch-hls-adfilter-firefox-9.9.9.zip',
    ]);
    expect(result.messages.join('\n')).toMatch(/borrado.*twitch-hls-adfilter-chrome-9\.9\.9\.zip/i);
  });

  test('si no había ningún ZIP, al negarse no borra nada', () => {
    const chrome = makeBuild('chrome');
    writeFileSync(join(chrome, TEST_BUILD_MARKER_FILE), '{}');
    const result = run();
    expect(result.ok).toBe(false);
    expect(result.removed).toEqual([]);
    expect(readdirSync(join(tmp, 'dist'))).toEqual(['chrome']);
  });

  test('el nombre del manifiesto lleva la marca de build de prueba', () => {
    expectRefusal((dir) => {
      const manifest = markManifest(readManifest('chrome'), resolveBuild({ DEBUG: '1' }));
      writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest));
    }, /marca de build de prueba.*nombre/);
  });

  test('el nombre del manifiesto lleva la marca antigua de los builds E2E', () => {
    expectRefusal((dir) => {
      const manifest = readManifest('chrome');
      manifest.name += ' (E2E)';
      writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest));
    }, /marca de build de prueba.*nombre/);
  });

  test('trae un mapa de fuente en línea', () => {
    expectRefusal((dir) => {
      writeFileSync(join(dir, 'content', 'injector.js'), `(()=>{})();\n${MAP_COMMENT}\n`);
    }, /mapa de fuente.*content\/injector\.js/);
  });

  test('trae un archivo .map', () => {
    expectRefusal((dir) => {
      writeFileSync(join(dir, 'content', 'injector.js.map'), '{"version":3}');
    }, /mapa de fuente.*content\/injector\.js\.map/);
  });

  test.each([
    ['http://www.twitch.tv/*', /http:\/\/www\.twitch\.tv/],
    ['*://*/*', /\*:\/\/\*\/\*/],
    ['*://example.com/*', /\*:\/\/example\.com/],
    ['<all_urls>', /<all_urls>/],
    ['file:///*', /file:\/\//],
    ['ws://www.twitch.tv/*', /ws:\/\//],
  ])('el manifiesto usa un esquema que no es https: %s', (pattern, reason) => {
    expectRefusal((dir) => {
      const manifest = readManifest('chrome');
      manifest.content_scripts[0].matches.push(pattern);
      writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest));
    }, reason);
  });

  test('el manifiesto no existe o no es JSON', () => {
    expectRefusal((dir) => rmSync(join(dir, 'manifest.json')), /manifest\.json/);
    rmSync(join(tmp, 'dist'), { recursive: true, force: true });
    expectRefusal((dir) => writeFileSync(join(dir, 'manifest.json'), '{'), /manifest\.json/);
  });

  test('un build E2E copiado a dist/chrome reúne varios motivos y se nombran todos', () => {
    const build = resolveBuild({ E2E: '1' });
    const files = [
      { name: 'manifest.json', data: Buffer.from(JSON.stringify(markManifest(readManifest('chrome'), build))) },
      { name: TEST_BUILD_MARKER_FILE, data: Buffer.from(JSON.stringify(testBuildMarker(build))) },
      { name: 'content/injector.js', data: Buffer.from(`self.x="http://${LOCAL}:8899";\n${MAP_COMMENT}`) },
    ];
    const problems = findNonProductionEvidence(files).join('\n');
    expect(problems).toMatch(/localhost/);
    expect(problems).toMatch(/marca de build de prueba/);
    expect(problems).toMatch(/mapa de fuente/);
  });

  test('las carpetas de los builds de prueba ni se miran ni se empaquetan', () => {
    makeBuild('chrome');
    const e2e = makeBuild('e2e-chrome');
    writeFileSync(join(e2e, TEST_BUILD_MARKER_FILE), '{}');
    makeBuild('debug-chrome');

    const result = run();
    expect(result.ok).toBe(true);
    expect(zips()).toEqual(['twitch-hls-adfilter-chrome-9.9.9.zip']);
    expect(existsSync(join(tmp, 'dist', 'twitch-hls-adfilter-e2e-chrome-9.9.9.zip'))).toBe(false);
  });
});

/**
 * La línea de órdenes (`npm run package` es `node scripts/package.mjs`): lo
 * que cuenta para quien la llama es el código de salida. El script empaqueta
 * el `dist/` que tiene al lado, así que se copia, con sus dos módulos y un
 * `package.json` mínimo, a un árbol temporal con su propio `dist/`.
 */
describe('package: la línea de órdenes', () => {
  function runCli() {
    mkdirSync(join(tmp, 'scripts'), { recursive: true });
    for (const name of ['package.mjs', 'package-lib.mjs', 'build-targets.mjs']) {
      cpSync(join(root, 'scripts', name), join(tmp, 'scripts', name));
    }
    writeFileSync(join(tmp, 'package.json'), JSON.stringify({ type: 'module', version: '9.9.9' }));
    return spawnSync(process.execPath, [join(tmp, 'scripts', 'package.mjs')], { encoding: 'utf8', timeout: 30000 });
  }

  test('con builds de producción termina con 0 y escribe los ZIP', () => {
    makeBuild('chrome');
    makeBuild('firefox', 'firefox');
    const result = runCli();
    expect(result.status).toBe(0);
    expect(zips().sort()).toEqual(['twitch-hls-adfilter-chrome-9.9.9.zip', 'twitch-hls-adfilter-firefox-9.9.9.zip']);
  });

  test('con un build de prueba termina con 1, lo explica y no escribe nada', () => {
    const chrome = makeBuild('chrome');
    makeBuild('firefox', 'firefox');
    writeFileSync(join(chrome, TEST_BUILD_MARKER_FILE), '{}');
    const result = runCli();
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/dist\/chrome NO es un build de producción/);
    expect(result.stderr).toMatch(/No se ha escrito ningún ZIP/);
    expect(zips()).toEqual([]);
  });

  test('sin nada que empaquetar termina con 1', () => {
    mkdirSync(join(tmp, 'dist'));
    expect(runCli().status).toBe(1);
  });
});

describe('esquemas del manifiesto', () => {
  test('un manifiesto solo con https no tiene problemas ni avisos', () => {
    const manifest = readManifest('chrome');
    manifest.host_permissions = ['https://www.twitch.tv/*'];
    for (const script of manifest.content_scripts) script.matches = ['https://www.twitch.tv/*'];
    expect(manifestSchemeIssues(manifest)).toEqual({ errors: [], warnings: [] });
  });

  test.each(['chrome', 'firefox'])('los manifiestos de %s solo usan https: ni errores ni avisos', (target) => {
    // S6 quitó el comodín de esquema `*://` de los manifiestos.
    expect(manifestSchemeIssues(readManifest(target))).toEqual({ errors: [], warnings: [] });
  });

  test('la excepción de los patrones heredados desapareció con su motivo', () => {
    expect(LEGACY_WILDCARD_PATTERNS).toEqual([]);
  });
});
