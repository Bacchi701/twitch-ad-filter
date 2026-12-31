/**
 * Lógica de `npm run package`: comprueba que cada `dist/<destino>` es un build
 * de producción y lo empaqueta en un ZIP. Sin dependencias: el ZIP (deflate) se
 * escribe a mano.
 *
 * Vive aparte de `scripts/package.mjs` (que solo es la línea de órdenes) para
 * poder probarla con carpetas temporales.
 *
 * Por qué se comprueba (F12): un ZIP es lo que acabaría en una tienda o en el
 * navegador de alguien. Un build de prueba reescribe los endpoints de Twitch a
 * `http://localhost`, pide permiso sobre `http://localhost/*` o lleva logs y
 * mapas de fuente. Aunque los builds de prueba ya no escriben en las carpetas
 * de producción (`scripts/build-targets.mjs`), aquí se mira el contenido y no
 * el nombre de la carpeta: si lo que hay no es de producción, no se empaqueta.
 */

import { deflateRawSync } from 'node:zlib';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { extname, relative, resolve, sep } from 'node:path';
import { PRODUCTION_DIRS, TEST_BUILD_MARKER_FILE, TEST_BUILD_NAME_TAG } from './build-targets.mjs';

/**
 * Patrones con el comodín de esquema `*://` (que incluye `http://`) que se
 * toleraban, con aviso, en los manifiestos heredados. El incremento 10 (S6)
 * los pasó a `https://`, así que la excepción queda vacía: cualquier esquema
 * que no sea https hace fallar `package`.
 */
export const LEGACY_WILDCARD_PATTERNS = Object.freeze([]);

/** Carpeta que Chrome escribe dentro de una extensión cargada sin empaquetar. */
const CHROME_METADATA_DIR = '_metadata';

/** Formatos binarios en los que no tiene sentido buscar texto. */
const BINARY_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.ico', '.webp', '.woff', '.woff2']);

/** Marca que llevaban en el nombre los builds E2E antes de `build-targets`. */
const OLD_E2E_NAME_MARK = '(E2E)';

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

/** @param {Buffer} buf */
function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

/**
 * Archivos de un build, con nombres relativos y `/` como separador. Se salta
 * `_metadata/` en la raíz: no es parte del build, la genera Chrome al cargar
 * la carpeta como extensión descomprimida.
 *
 * @param {string} dir
 * @param {string} [base]
 * @returns {Array<{name:string, data:Buffer}>}
 */
export function collect(dir, base = dir) {
  const out = [];
  for (const entry of readdirSync(dir).sort()) {
    if (dir === base && entry === CHROME_METADATA_DIR) continue;
    const full = resolve(dir, entry);
    if (statSync(full).isDirectory()) out.push(...collect(full, base));
    else out.push({ name: relative(base, full).split(sep).join('/'), data: readFileSync(full) });
  }
  return out;
}

/**
 * @param {Array<{name:string, data:Buffer}>} files
 * @returns {Buffer}
 */
export function zip(files) {
  const chunks = [];
  const central = [];
  let offset = 0;

  for (const file of files) {
    const nameBuf = Buffer.from(file.name, 'utf8');
    const compressed = deflateRawSync(file.data, { level: 9 });
    const crc = crc32(file.data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // versión necesaria
    local.writeUInt16LE(0x0800, 6); // flag UTF-8
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt32LE(0, 10); // fecha/hora fijas: builds reproducibles
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(file.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);

    chunks.push(local, nameBuf, compressed);

    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(0x02014b50, 0);
    dir.writeUInt16LE(20, 4);
    dir.writeUInt16LE(20, 6);
    dir.writeUInt16LE(0x0800, 8);
    dir.writeUInt16LE(8, 10);
    dir.writeUInt32LE(0, 12);
    dir.writeUInt32LE(crc, 16);
    dir.writeUInt32LE(compressed.length, 20);
    dir.writeUInt32LE(file.data.length, 24);
    dir.writeUInt16LE(nameBuf.length, 28);
    dir.writeUInt32LE(offset, 42);
    central.push(dir, nameBuf);

    offset += local.length + nameBuf.length + compressed.length;
  }

  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);

  return Buffer.concat([...chunks, centralBuf, end]);
}

/**
 * Todas las cadenas de un JSON, a cualquier profundidad (claves incluidas).
 * @param {unknown} value
 * @returns {string[]}
 */
function allStrings(value) {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(allStrings);
  if (value && typeof value === 'object') {
    return Object.entries(value).flatMap(([key, inner]) => [key, ...allStrings(inner)]);
  }
  return [];
}

/**
 * Esquemas del manifiesto: todo lo que tenga forma de URL o de patrón de
 * coincidencia tiene que ser https.
 *
 * @param {unknown} manifest
 * @returns {{errors:string[], warnings:string[]}}
 */
export function manifestSchemeIssues(manifest) {
  const errors = new Set();
  const warnings = new Set();
  for (const text of allStrings(manifest)) {
    if (text.includes('<all_urls>')) {
      errors.add(`el manifiesto usa «<all_urls>», que no se limita a https`);
      continue;
    }
    if (LEGACY_WILDCARD_PATTERNS.includes(text)) {
      warnings.add(
        `el manifiesto conserva el patrón heredado «${text}» (comodín de esquema, incluye http); ` +
          'se corrige con S6 en el incremento 10 del plan',
      );
      continue;
    }
    for (const match of text.matchAll(/([a-z*][a-z0-9+.*-]*):\/\//gi)) {
      if (match[1].toLowerCase() !== 'https') {
        errors.add(`el manifiesto usa un esquema que no es https: «${text.slice(0, 120)}»`);
      }
    }
  }
  return { errors: [...errors], warnings: [...warnings] };
}

/**
 * Busca en los archivos de un build señales de que no es de producción.
 *
 * @param {Array<{name:string, data:Buffer}>} files
 * @returns {string[]} Problemas encontrados; vacío si es de producción.
 */
export function findNonProductionEvidence(files) {
  const problems = [];

  for (const file of files) {
    if (file.name === TEST_BUILD_MARKER_FILE) {
      problems.push(`lleva la marca de build de prueba: existe ${file.name}`);
      continue;
    }
    if (extname(file.name).toLowerCase() === '.map') {
      problems.push(`trae un mapa de fuente: ${file.name}`);
    }
    if (BINARY_EXTENSIONS.has(extname(file.name).toLowerCase())) continue;

    const text = file.data.toString('latin1');
    if (/localhost/i.test(text)) problems.push(`aparece «localhost» en ${file.name}`);
    if (/\b127\.\d{1,3}\.\d{1,3}\.\d{1,3}\b|\[::1\]/.test(text)) {
      problems.push(`aparece una dirección de bucle local en ${file.name}`);
    }
    if (text.includes('sourceMappingURL')) problems.push(`trae un mapa de fuente (sourceMappingURL) en ${file.name}`);
    if (file.name !== 'manifest.json' && text.includes(TEST_BUILD_NAME_TAG)) {
      problems.push(`lleva la marca de build de prueba dentro de ${file.name}`);
    }
  }

  const manifestFile = files.find((file) => file.name === 'manifest.json');
  if (!manifestFile) {
    problems.push('falta manifest.json: no se puede comprobar que sea un build de producción');
    return problems;
  }
  /** @type {any} */
  let manifest;
  try {
    manifest = JSON.parse(manifestFile.data.toString('utf8'));
  } catch {
    problems.push('manifest.json no es JSON válido');
    return problems;
  }
  if (!manifest || typeof manifest !== 'object' || typeof manifest.name !== 'string') {
    problems.push('manifest.json no tiene la forma de un manifiesto');
    return problems;
  }
  if (manifest.name.includes(TEST_BUILD_NAME_TAG) || manifest.name.includes(OLD_E2E_NAME_MARK)) {
    problems.push(`lleva la marca de build de prueba en el nombre del manifiesto: «${manifest.name}»`);
  }
  problems.push(...manifestSchemeIssues(manifest).errors);

  return problems;
}

/**
 * Empaqueta los builds de producción que haya en `distDir`. Primero los
 * comprueba todos; si alguno no es de producción, no escribe ningún ZIP y
 * borra los de esta misma versión que hubiera de antes.
 *
 * @param {Object} opts
 * @param {string} opts.distDir
 * @param {string} opts.version
 * @param {(message:string)=>void} [opts.log]
 * @param {(message:string)=>void} [opts.warn]
 * @returns {{
 *   ok: boolean,
 *   packaged: Array<{target:string, file:string, count:number}>,
 *   skipped: string[],
 *   problems: Array<{target:string, problems:string[]}>,
 *   removed: string[],
 * }}
 */
export function packageBuilds({ distDir, version, log = () => {}, warn = () => {} }) {
  const skipped = [];
  const problems = [];
  /** @type {Array<{target:string, files:Array<{name:string, data:Buffer}>}>} */
  const ready = [];

  for (const target of PRODUCTION_DIRS) {
    const dir = resolve(distDir, target);
    if (!existsSync(dir)) {
      skipped.push(target);
      warn(`Omitido "${target}": no existe dist/${target}. Ejecuta npm run build.`);
      continue;
    }
    const files = collect(dir);
    const found = findNonProductionEvidence(files);
    if (found.length > 0) {
      problems.push({ target, problems: found });
      continue;
    }
    const manifest = JSON.parse(files.find((file) => file.name === 'manifest.json').data.toString('utf8'));
    for (const warning of manifestSchemeIssues(manifest).warnings) warn(`Aviso (${target}): ${warning}.`);
    ready.push({ target, files });
  }

  const zipName = (target) => `twitch-hls-adfilter-${target}-${version}.zip`;

  if (problems.length > 0) {
    for (const { target, problems: found } of problems) {
      warn(`dist/${target} NO es un build de producción y no se empaqueta:`);
      for (const problem of found) warn(`  - ${problem}`);
    }
    // Un ZIP de esta misma versión que quedara de una ejecución anterior ya
    // no corresponde a nada comprobado (pudo salir de un build de prueba, que
    // es el caso de F12). Si se quedara ahí, «no se ha escrito ningún ZIP»
    // sería verdad y aun así habría un ZIP con el nombre definitivo.
    const removed = [];
    for (const target of PRODUCTION_DIRS) {
      const file = resolve(distDir, zipName(target));
      if (!existsSync(file)) continue;
      rmSync(file, { force: true });
      removed.push(file);
      warn(`Borrado el ZIP anterior dist/${zipName(target)}: no corresponde a un build comprobado.`);
    }
    warn('No se ha escrito ningún ZIP. Ejecuta npm run build y vuelve a intentarlo.');
    return { ok: false, packaged: [], skipped, problems, removed };
  }

  const packaged = [];
  mkdirSync(distDir, { recursive: true });
  for (const { target, files } of ready) {
    const file = resolve(distDir, zipName(target));
    writeFileSync(file, zip(files));
    packaged.push({ target, file, count: files.length });
    log(`dist/${zipName(target)}  (${files.length} archivos)`);
  }

  if (packaged.length === 0) warn('No hay nada que empaquetar.');
  return { ok: packaged.length > 0, packaged, skipped, problems, removed: [] };
}
