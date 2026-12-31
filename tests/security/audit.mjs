#!/usr/bin/env node
/**
 * Auditoría de seguridad automatizada.
 *
 * Comprueba, sobre el código fuente y sobre el artefacto compilado:
 *   1. Ejecución dinámica de código (eval, Function, setTimeout con cadena…).
 *   2. Vectores de XSS (innerHTML, document.write, insertAdjacentHTML…).
 *   3. Permisos del manifiesto (principio de mínimo privilegio).
 *   4. CSP de las páginas de extensión.
 *   5. Recursos remotos y `web_accessible_resources` innecesarios.
 *   6. Exposición de datos del usuario (envío de cookies, credenciales,
 *      identificadores hacia terceros).
 *   7. Validación del origen en los canales `postMessage`.
 *   8. Secretos embebidos.
 *   9. Vulnerabilidades conocidas en dependencias (`npm audit`).
 *
 * Salida: informe legible + `reports/security-audit.json`. Código de salida 1
 * si hay algún hallazgo de severidad `high`.
 */

import { readFileSync, readdirSync, statSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve, dirname, relative, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** @type {Array<{severity:'high'|'medium'|'low', rule:string, file:string, line:number, detail:string}>} */
const findings = [];

/**
 * @param {'high'|'medium'|'low'} severity
 * @param {string} rule
 * @param {string} file
 * @param {number} line
 * @param {string} detail
 */
function report(severity, rule, file, line, detail) {
  findings.push({ severity, rule, file, line, detail });
}

/**
 * @param {string} dir
 * @param {(path:string)=>boolean} filter
 * @returns {string[]}
 */
function walk(dir, filter) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === '.git') continue;
    const full = resolve(dir, entry);
    if (statSync(full).isDirectory()) out.push(...walk(full, filter));
    else if (filter(full)) out.push(full);
  }
  return out;
}

/* -------------------------------------------------------------------------- */
/* 1-2. Análisis estático de patrones peligrosos                              */
/* -------------------------------------------------------------------------- */

const PATTERNS = [
  {
    rule: 'no-eval',
    severity: 'high',
    // `eval(` como llamada, no como parte de otro identificador.
    regex: /(^|[^.\w$])eval\s*\(/,
    detail: 'Ejecución dinámica de código: prohibida por la CSP de MV3.',
  },
  {
    rule: 'no-function-constructor',
    severity: 'high',
    regex: /new\s+Function\s*\(/,
    detail: 'El constructor Function equivale a eval.',
  },
  {
    rule: 'no-timer-string',
    severity: 'high',
    regex: /set(?:Timeout|Interval)\s*\(\s*['"`]/,
    detail: 'setTimeout/setInterval con una cadena ejecuta código dinámico.',
  },
  {
    rule: 'no-innerhtml',
    severity: 'high',
    regex: /\.(inner|outer)HTML\s*=/,
    detail: 'Asignación a innerHTML/outerHTML: vector directo de XSS.',
  },
  {
    rule: 'no-insert-adjacent-html',
    severity: 'high',
    regex: /insertAdjacentHTML\s*\(/,
    detail: 'insertAdjacentHTML inyecta marcado sin sanear.',
  },
  {
    rule: 'no-document-write',
    severity: 'high',
    regex: /document\s*\.\s*write(?:ln)?\s*\(/,
    detail: 'document.write permite inyección de marcado.',
  },
  {
    rule: 'no-unsafe-srcdoc',
    severity: 'medium',
    regex: /\.srcdoc\s*=/,
    detail: 'srcdoc crea un contexto de ejecución con marcado arbitrario.',
  },
  {
    rule: 'no-broadcast-postmessage',
    severity: 'high',
    regex: /postMessage\s*\([^)]*,\s*['"`]\*['"`]\s*\)/,
    detail: 'postMessage con destino "*": expone el mensaje a cualquier origen.',
  },
  {
    rule: 'no-credentials-include',
    severity: 'high',
    regex: /credentials\s*:\s*['"`]include['"`]/,
    detail: 'Envío de cookies del usuario en peticiones auxiliares.',
  },
  {
    rule: 'no-cookie-access',
    severity: 'high',
    regex: /document\s*\.\s*cookie/,
    detail: 'Lectura o escritura de cookies del usuario.',
  },
  {
    rule: 'no-localstorage-exfil',
    severity: 'medium',
    regex: /localStorage\s*\.\s*(getItem|key)\s*\(/,
    detail: 'Lectura de localStorage de la página (posible dato del usuario).',
  },
  {
    rule: 'no-remote-code',
    severity: 'high',
    regex: /importScripts\s*\(\s*['"`]https?:/,
    detail: 'Carga de código remoto: prohibida en MV3.',
  },
];

// Solo se audita lo que acaba en el navegador: el código fuente de la
// extensión y el artefacto compilado. Los tests y los scripts de build no se
// distribuyen.
const sourceFiles = walk(resolve(root, 'src'), (p) => ['.js', '.html'].includes(extname(p)));
const builtFiles = walk(resolve(root, 'dist'), (p) => ['.js', '.html'].includes(extname(p)));

for (const file of [...sourceFiles, ...builtFiles]) {
  const rel = relative(root, file);
  const lines = readFileSync(file, 'utf8').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    // Los comentarios que documentan estas reglas no son hallazgos.
    const stripped = line.replace(/^\s*(\/\/|\*|\/\*).*$/, '');
    for (const pattern of PATTERNS) {
      if (pattern.regex.test(stripped)) {
        report(pattern.severity, pattern.rule, rel, i + 1, `${pattern.detail} -> ${line.trim().slice(0, 120)}`);
      }
    }
  }
}

/* -------------------------------------------------------------------------- */
/* 3-5. Manifiesto: permisos, CSP, recursos                                   */
/* -------------------------------------------------------------------------- */

const ALLOWED_PERMISSIONS = new Set(['storage', 'declarativeNetRequest']);
const DANGEROUS_PERMISSIONS = new Set([
  'tabs',
  'cookies',
  'webRequest',
  'webRequestBlocking',
  'history',
  'bookmarks',
  'downloads',
  'management',
  'nativeMessaging',
  'debugger',
  'proxy',
  'privacy',
  'clipboardRead',
  'scripting',
  '<all_urls>',
]);

const manifests = [
  ...walk(resolve(root, 'src'), (p) => /manifest\.\w+\.json$/.test(p)),
  ...walk(resolve(root, 'dist'), (p) => p.endsWith('manifest.json')),
];

if (manifests.length === 0) {
  report('medium', 'manifest-missing', 'dist/', 0, 'No se encontró ningún manifiesto que auditar.');
}

for (const file of manifests) {
  const rel = relative(root, file);
  /** @type {any} */
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    report('high', 'manifest-invalid', rel, 0, `JSON inválido: ${err.message}`);
    continue;
  }

  if (manifest.manifest_version !== 3) {
    report('high', 'manifest-version', rel, 0, `Se esperaba Manifest V3, se encontró ${manifest.manifest_version}.`);
  }

  for (const permission of manifest.permissions || []) {
    if (DANGEROUS_PERMISSIONS.has(permission)) {
      report('high', 'permission-excessive', rel, 0, `Permiso de alto privilegio: "${permission}".`);
    } else if (!ALLOWED_PERMISSIONS.has(permission)) {
      report('medium', 'permission-unexpected', rel, 0, `Permiso fuera de la lista blanca: "${permission}".`);
    }
  }

  for (const host of manifest.host_permissions || []) {
    if (host === '<all_urls>' || host === '*://*/*' || host.startsWith('*://*/')) {
      report('high', 'host-permission-broad', rel, 0, `Permiso de host demasiado amplio: "${host}".`);
    }
    if (/^https?:\/\/localhost/.test(host) && !manifest.name.includes('E2E')) {
      report('high', 'host-permission-localhost', rel, 0, 'Permiso de localhost en un build de distribución.');
    }
  }

  const csp = manifest.content_security_policy?.extension_pages;
  if (!csp) {
    report('high', 'csp-missing', rel, 0, 'Falta content_security_policy.extension_pages.');
  } else {
    if (!/script-src\s+'self'/.test(csp)) {
      report('high', 'csp-script-src', rel, 0, "script-src debe ser exactamente 'self'.");
    }
    for (const unsafe of ["'unsafe-eval'", "'unsafe-inline'", 'http:', 'https:', '*']) {
      if (csp.includes(unsafe)) {
        report('high', 'csp-unsafe', rel, 0, `La CSP contiene una directiva insegura: ${unsafe}`);
      }
    }
    if (!/object-src\s+'none'/.test(csp)) {
      report('medium', 'csp-object-src', rel, 0, "Se recomienda object-src 'none'.");
    }
    if (!/base-uri\s+'none'/.test(csp)) {
      report('medium', 'csp-base-uri', rel, 0, "Se recomienda base-uri 'none' (bloquea el secuestro de rutas relativas).");
    }
  }

  if (manifest.web_accessible_resources?.length) {
    report(
      'medium',
      'web-accessible-resources',
      rel,
      0,
      'Hay recursos accesibles desde la web: amplían la superficie de ataque y aquí no son necesarios.',
    );
  }

  if (manifest.externally_connectable) {
    report('high', 'externally-connectable', rel, 0, 'externally_connectable permite que sitios externos hablen con la extensión.');
  }

  const serialized = JSON.stringify(manifest);
  const remote = serialized.match(/https?:\/\/(?!localhost)[\w.-]+/g) || [];
  for (const url of new Set(remote)) {
    report('high', 'manifest-remote-resource', rel, 0, `Referencia a un recurso remoto en el manifiesto: ${url}`);
  }
}

/* -------------------------------------------------------------------------- */
/* 7. Validación de origen en los canales postMessage                         */
/* -------------------------------------------------------------------------- */

for (const file of walk(resolve(root, 'src'), (p) => p.endsWith('.js'))) {
  const rel = relative(root, file);
  const code = readFileSync(file, 'utf8');
  if (!/addEventListener\(\s*['"]message['"]/.test(code)) continue;
  // Los listeners sobre `window` deben validar `event.origin` y `event.source`.
  if (/window\.addEventListener\(\s*['"]message['"]/.test(code)) {
    if (!code.includes('event.origin') || !code.includes('event.source')) {
      report(
        'high',
        'postmessage-origin-check',
        rel,
        0,
        'Listener de window.message sin validar event.origin y event.source.',
      );
    }
  }
}

/* -------------------------------------------------------------------------- */
/* 8. Secretos embebidos                                                       */
/* -------------------------------------------------------------------------- */

const SECRET_PATTERNS = [
  { rule: 'secret-generic', regex: /(api[_-]?key|secret|passwd|password|private[_-]?key)\s*[:=]\s*['"][^'"]{12,}['"]/i },
  { rule: 'secret-bearer', regex: /Bearer\s+[A-Za-z0-9._-]{20,}/ },
  { rule: 'secret-oauth', regex: /oauth:[a-z0-9]{20,}/i },
  { rule: 'secret-aws', regex: /AKIA[0-9A-Z]{16}/ },
];

for (const file of sourceFiles) {
  const rel = relative(root, file);
  const lines = readFileSync(file, 'utf8').split('\n');
  for (let i = 0; i < lines.length; i++) {
    for (const { rule, regex } of SECRET_PATTERNS) {
      if (regex.test(lines[i])) {
        report('high', rule, rel, i + 1, 'Posible credencial embebida en el código.');
      }
    }
  }
}

/* -------------------------------------------------------------------------- */
/* 9. Dependencias                                                             */
/* -------------------------------------------------------------------------- */

try {
  const raw = execFileSync('npm', ['audit', '--json', '--omit=dev'], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    shell: process.platform === 'win32',
  });
  const audit = JSON.parse(raw);
  const counts = audit.metadata?.vulnerabilities || {};
  for (const level of ['critical', 'high']) {
    if (counts[level] > 0) {
      report('high', 'npm-audit', 'package.json', 0, `${counts[level]} vulnerabilidad(es) de nivel ${level} en dependencias de producción.`);
    }
  }
  for (const level of ['moderate', 'low']) {
    if (counts[level] > 0) {
      report('low', 'npm-audit', 'package.json', 0, `${counts[level]} vulnerabilidad(es) de nivel ${level}.`);
    }
  }
} catch {
  report('low', 'npm-audit-unavailable', 'package.json', 0, 'No se pudo ejecutar `npm audit` (¿sin red?).');
}

/* -------------------------------------------------------------------------- */
/* Informe                                                                     */
/* -------------------------------------------------------------------------- */

const bySeverity = { high: [], medium: [], low: [] };
for (const finding of findings) bySeverity[finding.severity].push(finding);

const reportsDir = resolve(root, 'reports');
mkdirSync(reportsDir, { recursive: true });
writeFileSync(
  resolve(reportsDir, 'security-audit.json'),
  JSON.stringify({ generatedAt: new Date().toISOString(), findings, summary: {
    high: bySeverity.high.length,
    medium: bySeverity.medium.length,
    low: bySeverity.low.length,
  } }, null, 2),
);

const ICON = { high: '✗', medium: '!', low: '·' };
console.log('\n=== Auditoría de seguridad ===\n');
for (const level of ['high', 'medium', 'low']) {
  for (const f of bySeverity[level]) {
    console.log(`${ICON[level]} [${level}] ${f.rule}  ${f.file}${f.line ? `:${f.line}` : ''}`);
    console.log(`    ${f.detail}`);
  }
}
console.log(
  `\nResumen: ${bySeverity.high.length} altas, ${bySeverity.medium.length} medias, ${bySeverity.low.length} bajas.`,
);
console.log(`Informe: ${relative(root, resolve(reportsDir, 'security-audit.json'))}\n`);

if (bySeverity.high.length > 0) {
  console.error('La auditoría ha fallado: hay hallazgos de severidad alta.');
  process.exit(1);
}
console.log('Auditoría superada.');
