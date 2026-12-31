/**
 * Lógica del escáner de datos sensibles (la CLI es scripts/secret-scan.mjs).
 *
 * Busca VALORES, no menciones: el código puede nombrar `sig`, `token` o
 * `play_session_id` sin problema; lo que bloquea es un JWT, una firma o un ID
 * de sesión reales, IPs públicas, cabeceras `Authorization` o cookies con
 * credencial, tokens de Twitch/GitHub/npm/AWS, claves privadas, correos
 * personales y rutas de usuario. No tiene mecanismo de excepciones: un falso
 * positivo se corrige ajustando la regla en un commit aparte.
 *
 * Convención de saneado: los valores ficticios son ceros o `REDACTED` (los
 * esquemas como «OAuth REDACTED» también valen) y las IPs, de documentación
 * (192.0.2.x, 2001:db8::). Las reglas aceptan esos valores.
 *
 * Para que las codificaciones corrientes no lo esquiven, cada línea se analiza
 * tal cual y además normalizada (sin escapes JSON/JS, sin entidades HTML, con
 * hasta tres niveles de codificación de URL y con las series base64 que decodifican
 * a texto). Las cookies y cabeceras en formato name/value se buscan por objeto,
 * aunque el JSON tenga saltos de línea. Los archivos UTF-16/UTF-32 y mixtos se
 * decodifican, y de los binarios se revisan sus cadenas y sus bloques comprimidos.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { isIPv4, isIPv6 } from 'node:net';
import { basename, dirname, isAbsolute, relative } from 'node:path';
import { gunzipSync, inflateRawSync, inflateSync } from 'node:zlib';

// ---------------------------------------------------------------------------
// Rutas que nunca se versionan

const SENSITIVE_PATHS = [
  { re: /(^|\/)\.env(rc)?(\.(?!example$)[^/]+)?$/i, what: 'archivo .env' },
  { re: /\.har(\.json)?$/i, what: 'captura HAR (incluye cabeceras y cookies)' },
  { re: /(^|\/)eval\/raw\//i, what: 'captura cruda (eval/raw/ no se versiona)' },
  { re: /(^|\/)eval\/(.*\/)?[^/]*\.(raw|sensitive)\./i, what: 'resultado con datos sensibles (*.raw.* o *.sensitive.*)' },
  { re: /\.(pem|key|p12|pfx|crx)$/i, what: 'clave, certificado o extensión firmada' },
  { re: /(^|\/)id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/, what: 'clave SSH' },
  // Exportaciones de cookies (los JSON se revisan por contenido, no por nombre).
  { re: /(^|\/)cookies\.txt$|(^|\/)[^/]*cookies?[^/]*\.(sqlite|db)$/i, what: 'archivo de cookies' },
  { re: /(^|\/)(Cookies|Login Data|Web Data)(-journal)?$/, what: 'base de datos de un navegador (cookies o credenciales)' },
  { re: /(^|\/)(Local Storage|Session Storage|IndexedDB|leveldb)\//i, what: 'almacenamiento de un perfil de navegador' },
  { re: /(^|\/)\.?(chrome|browser|puppeteer)-profile[^/]*\//i, what: 'perfil del navegador de pruebas' },
  { re: /(^|\/)storage-?state\.json$/i, what: 'estado de sesión de un navegador automatizado' },
  { re: /(^|\/)\.(netrc|git-credentials)$/, what: 'credenciales' },
  { re: /\.(heapsnapshot|cpuprofile)$|\.trace\.json$/i, what: 'volcado del navegador (puede contener datos de la página)' },
  { re: /\.saz$/i, what: 'sesión de Fiddler (tráfico completo)' },
  { re: /\.(zip|xpi|gz|gzip|tgz|7z|br|zst|zlib|lz4|rar|tar|bz2|xz)$/i, what: 'archivo comprimido (no se versiona)' },
  { re: /(^|\/)\.claude\/settings\.local\.json$/, what: 'ajustes locales de Claude Code' },
  { re: /(^|\/)CLAUDE\.local\.md$/, what: 'memoria local de Claude Code' },
];

/** Devuelve el motivo si la ruta no debe versionarse nunca, o null. */
export function sensitivePath(path) {
  const normalized = path.replace(/\\/g, '/');
  const hit = SENSITIVE_PATHS.find(({ re }) => re.test(normalized));
  return hit ? hit.what : null;
}

// ---------------------------------------------------------------------------
// Decodificación de archivos

const BINARY_EXT = /\.(png|jpe?g|gif|ico|webp|woff2?|ttf|otf|pdf)$/i;
const MAGIC = [
  { ext: /\.png$/i, ok: (b) => b[0] === 0x89 && b.toString('latin1', 1, 4) === 'PNG' },
  { ext: /\.jpe?g$/i, ok: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { ext: /\.gif$/i, ok: (b) => b.toString('latin1', 0, 4) === 'GIF8' },
  { ext: /\.ico$/i, ok: (b) => b[0] === 0 && b[1] === 0 && b[2] === 1 && b[3] === 0 },
  { ext: /\.webp$/i, ok: (b) => b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP' },
  { ext: /\.woff$/i, ok: (b) => b.toString('latin1', 0, 4) === 'wOFF' },
  { ext: /\.woff2$/i, ok: (b) => b.toString('latin1', 0, 4) === 'wOF2' },
  { ext: /\.(ttf|otf)$/i, ok: (b) => ['\0\x01\0\0', 'OTTO', 'true'].includes(b.toString('latin1', 0, 4)) },
  { ext: /\.pdf$/i, ok: (b) => b.toString('latin1', 0, 5) === '%PDF-' },
];

function decodeUtf32(buf, littleEndian) {
  let out = '';
  for (let i = 0; i + 3 < buf.length; i += 4) {
    const cp = littleEndian ? buf.readUInt32LE(i) : buf.readUInt32BE(i);
    out += cp <= 0x10ffff ? String.fromCodePoint(cp) : '\ufffd';
  }
  return out;
}

const utf16be = (buf) => Buffer.from(buf.subarray(0, buf.length - (buf.length % 2))).swap16().toString('utf16le');

/**
 * Textos candidatos de un archivo: la decodificación principal (UTF-8, UTF-16 o
 * UTF-32 por BOM o por la posición de los NUL) y, si hay bytes NUL, también las
 * lecturas alternativas, por si el archivo mezcla codificaciones (PowerShell 5.1
 * añade en UTF-16 con `>>` aunque el archivo esté en UTF-8).
 */
export function decodeTexts(buf) {
  let primary;
  let bom = true;
  if (buf[0] === 0xff && buf[1] === 0xfe && buf[2] === 0 && buf[3] === 0) primary = decodeUtf32(buf.subarray(4), true);
  else if (buf[0] === 0 && buf[1] === 0 && buf[2] === 0xfe && buf[3] === 0xff) primary = decodeUtf32(buf.subarray(4), false);
  else if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) primary = buf.subarray(3).toString('utf8');
  else if (buf[0] === 0xff && buf[1] === 0xfe) primary = buf.subarray(2).toString('utf16le');
  else if (buf[0] === 0xfe && buf[1] === 0xff) primary = utf16be(buf.subarray(2));
  else {
    bom = false;
    if (!buf.includes(0)) return [buf.toString('utf8')];
    const sample = buf.subarray(0, 4096);
    let even = 0;
    let odd = 0;
    for (let i = 0; i < sample.length; i++) if (sample[i] === 0) (i % 2 ? odd++ : even++);
    primary =
      odd > sample.length / 8 && even < odd / 4
        ? buf.toString('utf16le')
        : even > sample.length / 8 && odd < even / 4
          ? utf16be(buf)
          : buf.toString('utf8');
  }
  // Con BOM UTF-16/32 o con bytes NUL puede haber tramos en otra codificación (PowerShell
  // 5.1 añade en UTF-16 con >> a un archivo UTF-8, y Git Bash al revés): se leen todas.
  if (!bom || buf.includes(0) || primary.includes('�')) {
    return [...new Set([primary, buf.toString('latin1').replace(/\0/g, ''), buf.toString('utf16le'), buf.subarray(1).toString('utf16le'), buf.toString('utf8')])];
  }
  return [primary];
}

function tryInflate(data) {
  try {
    return inflateSync(data).toString('latin1');
  } catch {
    return null;
  }
}

const MAX_INFLATED = 64 * 1024 * 1024;

/**
 * Contenedores comprimidos reconocidos por su firma, con cualquier extensión
 * (docx, xlsx, pptx, odt… son ZIP): devuelve [{ name, buf }] con su contenido,
 * null si no es un contenedor, o lanza si no se puede leer.
 */
export function containerEntries(buf, depth = 0) {
  if (buf[0] === 0x1f && buf[1] === 0x8b) return [{ name: '(gzip)', buf: gunzipSync(buf, { maxOutputLength: MAX_INFLATED }) }];
  if (!(buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04)) return null;
  // ZIP: se recorre el directorio central (sirve también con descriptores de datos).
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd === -1) throw new Error('ZIP sin directorio central');
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  const entries = [];
  let total = 0;
  for (let n = 0; n < Math.min(count, 2000); n++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) throw new Error('ZIP con el directorio central dañado');
    const method = buf.readUInt16LE(off + 10);
    const size = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const local = buf.readUInt32LE(off + 42);
    const name = buf.toString('utf8', off + 46, off + 46 + nameLen);
    off += 46 + nameLen + extraLen + commentLen;
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const data = buf.subarray(start, start + size);
    let content;
    if (method === 0) content = data;
    else if (method === 8) content = inflateRawSync(data, { maxOutputLength: MAX_INFLATED });
    else throw new Error(`ZIP con un método de compresión no soportado (${method})`);
    total += content.length;
    if (total > MAX_INFLATED) throw new Error('ZIP demasiado grande para revisarlo');
    const nested = depth < 2 ? containerEntries(content, depth + 1) : null;
    if (nested) entries.push(...nested.map((e) => ({ name: `${name}/${e.name}`, buf: e.buf })));
    else entries.push({ name, buf: content });
  }
  return entries;
}

/** Texto revisable de un binario auténtico: sus cadenas imprimibles y sus bloques comprimidos. */
function binaryTexts(path, buf) {
  const texts = [buf.toString('latin1').match(/[\x20-\x7e]{8,}/g)?.join('\n') ?? ''];
  if (/\.png$/i.test(path)) {
    // Chunks zTXt (comprimidos) e iTXt (opcionalmente comprimidos).
    for (let off = 8; off + 12 <= buf.length; ) {
      const len = buf.readUInt32BE(off);
      const type = buf.toString('latin1', off + 4, off + 8);
      const data = buf.subarray(off + 8, off + 8 + len);
      const kwEnd = data.indexOf(0);
      if (type === 'zTXt' && kwEnd !== -1) {
        // palabra clave \0 método(1) datos-zlib
        texts.push(tryInflate(data.subarray(kwEnd + 2)) ?? data.toString('latin1'));
      } else if (type === 'iTXt' && kwEnd !== -1) {
        // palabra clave \0 comprimido(1) método(1) idioma \0 palabra-traducida \0 texto
        const langEnd = data.indexOf(0, kwEnd + 3);
        const textStart = langEnd === -1 ? -1 : data.indexOf(0, langEnd + 1) + 1;
        const body = textStart > 0 ? data.subarray(textStart) : data;
        texts.push((data[kwEnd + 1] === 1 ? tryInflate(body) : null) ?? body.toString('latin1'));
      }
      off += 12 + len;
    }
  }
  if (/\.pdf$/i.test(path)) {
    const raw = buf.toString('latin1');
    for (const m of raw.matchAll(/stream\r?\n/g)) {
      const start = m.index + m[0].length;
      const end = raw.indexOf('endstream', start);
      if (end === -1) break;
      const inflated = tryInflate(buf.subarray(start, end));
      if (inflated) texts.push(inflated);
    }
  }
  return texts;
}

// ---------------------------------------------------------------------------
// Normalización de líneas

const NAMED_ENTITIES = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', sol: '/', colon: ':', equals: '=', percnt: '%' };

function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,8});/gi, (m, e) => {
    if (e[0] === '#') {
      const cp = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    }
    return NAMED_ENTITIES[e.toLowerCase()] ?? m;
  });
}

function percentDecode(s) {
  return s.replace(/%([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

function unescapeJs(s) {
  return s
    .replace(/\\u\{([0-9A-Fa-f]{1,6})\}/g, (_, h) => String.fromCodePoint(Math.min(parseInt(h, 16), 0x10ffff)))
    .replace(/\\u([0-9A-Fa-f]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\\x([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\\[nr]/g, '\n')
    .replace(/\\t/g, '\t')
    .replace(/\\[fbv0]/g, ' ')
    .replace(/\\([\\"'/`])/g, '$1');
}

/** Series base64/base64url que decodifican a texto (cuerpos de CDP, HAR…), también UTF-8 no ASCII. */
function base64Texts(s) {
  const out = [];
  let budget = 64 * 1024 * 1024;
  for (const m of s.matchAll(/[A-Za-z0-9+/_-]{40,}={0,2}/g)) {
    if (out.length >= 500 || budget <= 0) break;
    const run = m[0];
    if (run.length > 16 * 1024 * 1024) continue; // un binario enorme (un segmento .ts) no es texto
    budget -= run.length;
    const bytes = Buffer.from(run.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    if (bytes.length < 20) continue;
    const text = bytes.toString('utf8');
    if (text.includes('\ufffd')) continue;
    let printable = 0;
    for (const ch of text) if (ch === '\t' || ch === '\n' || ch === '\r' || ch >= ' ') printable++;
    if (printable / [...text].length >= 0.9) out.push(text);
  }
  return out;
}

/** Variantes normalizadas de una línea (sin repetir). */
export function lineVariants(line) {
  const out = [line];
  let current = line;
  for (let round = 0; round < 4; round++) {
    let next = decodeEntities(unescapeJs(current));
    if (round < 3) next = percentDecode(next);
    if (next === current) break;
    out.push(next);
    current = next;
  }
  for (const decoded of base64Texts(current)) {
    out.push(decoded);
    const normalized = percentDecode(decodeEntities(unescapeJs(decoded)));
    if (normalized !== decoded) out.push(normalized);
  }
  return [...new Set(out)];
}

// ---------------------------------------------------------------------------
// Ayudas de las reglas

function isSensitiveIPv4(ip) {
  const [a, b, c, d] = ip.split('.').map(Number);
  if (a === 0 || a === 127 || a >= 224) return false; // sin especificar, loopback, multicast/reservadas
  if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return false; // privadas
  if (a === 169 && b === 254) return false; // enlace local
  if (a === 100 && b >= 64 && b <= 127) return false; // CGNAT compartida
  if ((a === 192 && b === 0 && c === 2) || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113)) {
    return false; // rangos de documentación (RFC 5737)
  }
  if (a === 198 && (b === 18 || b === 19)) return false; // pruebas de rendimiento (RFC 2544)
  if (c === 0 && d === 0) return false; // dirección de red o versión (1.2.0.0)
  // Resolvers DNS públicos: aparecen en documentación y no identifican a nadie.
  return !['1.1.1.1', '1.0.0.1', '8.8.8.8', '8.8.4.4', '9.9.9.9', '149.112.112.112', '208.67.222.222', '208.67.220.220'].includes(ip);
}

function isSensitiveIPv6(ip) {
  const lower = ip.toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
  if (mapped) return isSensitiveIPv4(mapped[1]);
  const groups = lower.split(':').filter(Boolean);
  // Demasiado corta para ser la IP de alguien (y así se evitan falsos positivos como a::b).
  if (groups.length < 3 || !groups.some((g) => g.length >= 3)) return false;
  if (!lower.includes('::') && groups.length !== 8) return false;
  if (/^(fe[89ab]|f[cd]|ff)/.test(lower)) return false; // enlace local, ULA, multicast
  if (/^2001:0?db8:|^3fff:/.test(lower)) return false; // documentación (RFC 3849 y RFC 9637)
  return true;
}

const isSensitiveIp = (s) => (isIPv4(s) ? isSensitiveIPv4(s) : isIPv6(s) ? isSensitiveIPv6(s) : false);

// Lo que precede a una versión («Chrome/137.0.0.0», «"version": "1.2.0.0"», «v2.0.1.3»), que no es una dirección.
const VERSION_CONTEXT =
  /(?:\b(?:Chrome|Chromium|HeadlessChrome|Firefox|FxiOS|CriOS|Safari|Version|Edg|EdgA|Edge|OPR|AppleWebKit|Gecko|Mozilla|Trident|ESR|rv|version|versi[oó]n(?:es)?|v)(?:\/|:|\s+|["']?\s*[:=]\s*["']?|\s*\()|\bv)$/i;

// ¿Parece un ID aleatorio (hexadecimal, de dispositivo…) y no un nombre de variable?
// Lleva cifras, o tiene entropía alta, o mezcla mayúsculas y minúsculas al azar
// (con mayúsculas seguidas, cosa rara en camelCase: «generateSessionIdentifier»).
function entropy(s) {
  const freq = new Map();
  for (const ch of s) freq.set(ch, (freq.get(ch) ?? 0) + 1);
  let h = 0;
  for (const n of freq.values()) h -= (n / s.length) * Math.log2(n / s.length);
  return h;
}
function isIdLike(value) {
  if ((value.match(/\d/g) ?? []).length >= 2 || entropy(value) >= 4.3) return true;
  const upper = (value.match(/[A-Z]/g) ?? []).length / value.length;
  const lower = (value.match(/[a-z]/g) ?? []).length / value.length;
  return value.length >= 24 && upper >= 0.25 && upper <= 0.75 && lower >= 0.15 && /[A-Z]{2}/.test(value);
}

// Valores de un fixture saneado o de una plantilla.
const isPlaceholder = (value) =>
  /^(?:(?:OAuth|Bearer|Basic|token|v[1-4]\.(?:public|local)\.)\s*)?(?:REDACTED|<[^>]*>|\$\{[^}]*\}|\{\{[^}]*\}\}|x+|0+|\*+|\.{3}|…|null|undefined)$/i.test(value);
// Solo ceros (con guiones y marcadores como click…_fake): la convención de saneado.
const isZeroish = (value) => /^0*$/.test(value.replace(/REDACTED|_?fake|click|[-:.]/gi, ''));
const isRealValue = (value) => !isPlaceholder(value) && !isZeroish(value);
// ¿El valor capturado iba entre comillas? (en JSON y cabeceras capturadas, un ID es una cadena)
const isQuotedValue = (m) => /["'`]$|%22$/.test(m[0].slice(0, m[0].length - m[1].length));
const isDottedIdentifier = (v) => /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/.test(v);

/**
 * Un token de acceso de Twitch (JSON con adblock, device_id, user_ip…) está saneado
 * si todos sus identificadores son null, ceros, REDACTED o IPs de documentación.
 */
function tokenJsonIsSanitized(raw) {
  const text = unescapeJs(percentDecode(percentDecode(raw)));
  const fields = [...text.matchAll(/"(device_id|user_id|user_ip|unique_id|channel_id|vod_id|session_id)"\s*:\s*(null|-?\d+|"([^"]*)")/gi)];
  if (!fields.length) return /REDACTED/i.test(text);
  return fields.every(([, key, raw2, str]) => {
    if (raw2 === 'null') return true;
    const value = str ?? raw2;
    if (/user_ip/i.test(key)) return !isSensitiveIp(value);
    return !isRealValue(value) || (/channel_id|vod_id/i.test(key)); // el canal no identifica a nadie
  });
}

const Q = String.raw`(?:\\?["'` + '`' + String.raw`]|%22)?`; // comilla opcional (también escapada, invertida o codificada)
// Separador clave → valor: «=», «:», «=>» (inspect de Node), «|» (tabla Markdown), tabulador, cierre XML.
const SEP = String.raw`[ \t]{0,64}(?:=>|[=:|\t>]|%3A|%3D)[ \t]{0,8}`;
const SECRET_KEYS =
  'auth-token|auth_token|oauth_token|persistent|twilight-user|api_token|server_session_id|unique_id_durable|unique_id|local_copy_unique_id|access_token|refresh_token|authToken|client_secret|_authToken|KP_UIDz|KP_UIDz-ssn';
const SECRET_KEY_RE = new RegExp(`^(?:${SECRET_KEYS})$`, 'i');
const SECRET_FIELD_RE = new RegExp(
  String.raw`^(?:${SECRET_KEYS}|authorization|cookie|set-cookie|x-device-id|client-session-id|client-integrity|x-kpsdk-[a-z]+|login|sudo)$`,
  'i',
);
const ID_KEYS = String.raw`device[_-]?id|unique[_-]?id|client[_-]?session[_-]?id|(?:video|ad)[_-]?session[_-]?id|session[_-]?id|x[_-]?device[_-]?id`;

/** Validación del valor de un par clave-valor según la clave. */
function checkKeyValue(key, value) {
  const k = key.toLowerCase();
  if (/^(?:sig|nauthsig|signature)$/.test(k)) return /^[0-9a-f]{32,}$/i.test(value) && isRealValue(value);
  if (/^play[_-]?session[_-]?id$/i.test(k)) return /^[0-9a-f]{16,}$/i.test(value) && isRealValue(value);
  if (k === 'client-integrity') return /^v[1-4]\.(?:public|local)\.[A-Za-z0-9_-]{20,}/.test(value);
  if (k === 'authorization') return /^(?:OAuth|Bearer|Basic)\s+\S{12,}/i.test(value) && isRealValue(value.replace(/^\S+\s+/, ''));
  if (k === 'token' || k === 'nauth') return value.length >= 20 && isRealValue(value) && !tokenJsonIsSanitized(value);
  if (k === 'cookie' || k === 'set-cookie') return /(?:auth-token|persistent|twilight-user|server_session_id|unique_id)=\S{8,}/i.test(value);
  return isRealValue(value) && !isDottedIdentifier(value) && (isIdLike(value) || /%[0-9A-F]{2}/i.test(value));
}

/**
 * Reglas por línea: id, descripción y expresión global (con cuantificadores
 * acotados para evitar retrocesos catastróficos). `check` (opcional) recibe la
 * coincidencia (con grupos e índice) y la variante de línea, y devuelve false si
 * no es un hallazgo real. `skipPath` excluye archivos concretos. `wrapped`: la
 * regla también se aplica a los tokens partidos en varias líneas.
 */
export const RULES = [
  { id: 'jwt', wrapped: true, what: 'JWT', re: /(?<![A-Za-z0-9])eyJ[A-Za-z0-9_-]{8,8192}\.eyJ[A-Za-z0-9_-]{8,8192}\.[A-Za-z0-9_-]{0,8192}/g },
  { id: 'jwe', wrapped: true, what: 'JWE (token cifrado)', re: /(?<![A-Za-z0-9])eyJ[A-Za-z0-9_-]{10,8192}(?:\.[A-Za-z0-9_-]{0,8192}){4}(?![A-Za-z0-9.])/g },
  { id: 'paseto', wrapped: true, what: 'token PASETO (p. ej. Client-Integrity)', re: /(?<![A-Za-z0-9])v[1-4]\.(?:public|local)\.[A-Za-z0-9_-]{40,8192}/g },
  {
    id: 'sig',
    what: 'firma sig= o nauthsig= con valor',
    re: /(?<![A-Za-z0-9])(?:nauth)?sig(?:=|%3D)([0-9a-f]{16,512}|[A-Za-z0-9%._~+/-]{24,2048})/gi,
    check: (m) => isRealValue(m[1]),
  },
  {
    id: 'signature',
    what: 'firma de un token de acceso',
    re: new RegExp(String.raw`(?<![A-Za-z0-9_])${Q}(?:signature|nauthsig|sig)${Q}${SEP}${Q}([0-9a-f]{32,512})`, 'gi'),
    check: (m) => isRealValue(m[1]),
  },
  {
    id: 'token',
    what: 'token= o nauth= con valor',
    re: /(?<![A-Za-z0-9])(?:[A-Za-z]{1,30}_?)?(?:token|nauth)(?:=|%3D)(%7B(?:%22|%5C%22)[A-Za-z]|\{\\?"[A-Za-z]|[A-Za-z0-9%._~+/-]{20,4096})/gi,
    check: (m, line) => {
      if (/^(?:%7B|\{)/i.test(m[1])) return !tokenJsonIsSanitized(line.slice(m.index, m.index + 1200));
      return isRealValue(m[1]) && !isDottedIdentifier(m[1]);
    },
  },
  {
    id: 'access-token-json',
    what: 'token de acceso de Twitch (JSON con adblock/authorization/device_id…)',
    re: /["']?(?:value|token|nauth)["']?[ \t]{0,8}:[ \t]{0,8}["']\{[ \t]{0,8}\\{0,3}["'](?:adblock|authorization|chansub|device_id|expires|user_id|user_ip|vod_id)\\{0,3}["']/gi,
    check: (m, line) => !tokenJsonIsSanitized(line.slice(m.index, m.index + 1200)),
  },
  {
    id: 'user-id',
    what: 'user_id de Twitch con valor',
    re: /\\{0,3}["']user_id\\{0,3}["'][ \t]{0,8}:[ \t]{0,8}\\{0,3}["']?(\d{5,20})/g,
    check: (m) => isRealValue(m[1]),
  },
  {
    id: 'play-session-id',
    what: 'play_session_id con valor',
    re: new RegExp(String.raw`(?<![A-Za-z_])${Q}(?:play_session_id|playSessionId|play-session-id)${Q}${SEP}${Q}([0-9a-f]{16,128})`, 'gi'),
    check: (m) => isRealValue(m[1]),
  },
  {
    id: 'twitch-session-field',
    what: 'identificador de sesión o dispositivo de Twitch',
    re: new RegExp(String.raw`(?<![A-Za-z_-])(?:${ID_KEYS}|x-device-id|client-session-id)${Q}${SEP}${Q}([0-9A-Za-z]{16,128})`, 'gi'),
    check: (m, line) => isRealValue(m[1]) && (isQuotedValue(m) || (isIdLike(m[1]) && line[m.index + m[0].length] !== '(')),
  },
  {
    id: 'secret-key-value',
    what: 'cookie o credencial de Twitch con valor (auth-token, persistent, access_token…)',
    re: new RegExp(String.raw`(?<![A-Za-z0-9_-])${Q}(?:${SECRET_KEYS})${Q}${SEP}${Q}([A-Za-z0-9%._~+/=-]{16,4096})`, 'gi'),
    check: (m) => isRealValue(m[1]) && (isIdLike(m[1]) || /%[0-9A-F]{2}/i.test(m[1])) && !isDottedIdentifier(m[1]),
  },
  {
    id: 'secret-argument-pair',
    what: 'clave y valor sensibles pasados como argumentos (Cookie("auth-token", …), set("sig", …))',
    re: new RegExp(
      String.raw`(?<![A-Za-z0-9_-])(["'` + '`' + String.raw`])(${SECRET_KEYS}|sig|nauthsig|signature|play_session_id|${ID_KEYS}|x-device-id|client-session-id|client-integrity|token|nauth|authorization|cookie|set-cookie)\1[ \t]{0,8},[ \t]{0,8}(["'` + '`' + String.raw`])([^"'` + '`' + String.raw`\n]{8,4096})\3`,
      'gi',
    ),
    check: (m) => checkKeyValue(m[2], m[4]),
  },
  {
    id: 'secret-table-column',
    what: 'credencial o ID en una tabla (Format-Table de PowerShell, columnas)',
    re: new RegExp(String.raw`(?<![A-Za-z0-9_-])(${SECRET_KEYS}|x-device-id|client-session-id|${ID_KEYS}|play_session_id|signature|sig)[ \t]{2,64}([0-9A-Za-z%._~+/=-]{16,4096})(?![^\s|])`, 'gi'),
    check: (m) => checkKeyValue(m[1], m[2]),
  },
  {
    id: 'cookie-netscape',
    what: 'cookie de Twitch en formato cookies.txt',
    re: new RegExp(String.raw`\t(?:${SECRET_KEYS}|login|sudo)\t([^\t\s]{8,4096})`, 'g'),
    check: (m) => isRealValue(m[1]),
  },
  {
    id: 'rads-token',
    wrapped: true,
    what: 'X-TV-TWITCH-AD-RADS-TOKEN con valor',
    re: /X-TV-TWITCH-AD-RADS-TOKEN\\?["']?[ \t]{0,8}(?:=>|[=:])[ \t]{0,8}\\?["']?(?:eyJ[A-Za-z0-9_-]{4,}\.|[A-Za-z0-9_-]{40,})/g,
  },
  {
    id: 'twitch-id-attr',
    what: 'ID de sesión o de impresión de Twitch en un atributo HLS (o en su JSON)',
    re: /(?:VIDEO-SESSION-ID|SERVING-ID|X-TV-TWITCH-[A-Z-]{0,40}?(?:SESSIONID|SESSION-ID|BEACON-ID))\\?["']?[ \t]{0,8}(?:=>|[=:])[ \t]{0,8}\\?["']?([^"'\\,}\s]{1,200})/g,
    check: (m) => isRealValue(m[1]),
  },
  {
    id: 'twitch-session-data',
    what: 'ID de sesión en EXT-X-SESSION-DATA',
    re: /DATA-ID="[^"]{0,80}(?:SESSION-ID|SERVING-ID|USER-ID|DEVICE-ID)[^"]{0,40}"[ \t]{0,8},[ \t]{0,8}VALUE="([^"]{0,200})"/gi,
    check: (m) => isRealValue(m[1]),
  },
  {
    id: 'twitch-url-token',
    wrapped: true,
    what: 'token opaco en una URL de Twitch (/trigger/, /v1/segment/, /v1/playlist/)',
    re: /\/(?:trigger|v1\/segment|v1\/playlist)\/[A-Za-z0-9_-]{40,8192}/g,
  },
  { id: 'twitch-url-param', wrapped: true, what: 'parámetro dna= o acmb= con valor', re: /[?&;](?:dna|acmb)=[A-Za-z0-9_%.-]{40,8192}/gi },
  {
    id: 'kasada',
    what: 'cabecera de Kasada (x-kpsdk-*) con valor',
    re: /x-kpsdk-(?:ct|cd|h|v|r|st|fc)["']?[ \t]{0,8}[:=][ \t]{0,8}["']?[A-Za-z0-9_.-]{40,8192}/gi,
  },
  {
    id: 'authorization',
    what: 'cabecera Authorization con credencial',
    re: new RegExp(String.raw`Authorization${Q}${SEP}${Q}[ \t]{0,8}(?:OAuth|Bearer|Basic|token)(?:[ \t]{1,8}|\+)([A-Za-z0-9._~+/=-]{12,4096})`, 'gi'),
    check: (m) => isRealValue(m[1]),
  },
  {
    id: 'twitch-oauth',
    what: 'token OAuth de Twitch',
    re: /(?<![A-Za-z0-9])OAuth(?:[ \t]{1,8}|\+)([a-z0-9]{30})(?![A-Za-z0-9])/g,
    check: (m) => isRealValue(m[1]),
  },
  {
    id: 'irc-oauth',
    what: 'token OAuth de Twitch en formato oauth:',
    re: /(?<![A-Za-z0-9])oauth:([a-z0-9]{30})(?![A-Za-z0-9])/gi,
    check: (m) => isRealValue(m[1]),
  },
  { id: 'github-token', wrapped: true, what: 'token de GitHub', re: /(?<![A-Za-z0-9])(?:gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9_]{60,255})/g },
  { id: 'npm-token', what: 'token de npm', re: /(?<![A-Za-z0-9])npm_[A-Za-z0-9]{36}(?![A-Za-z0-9])/g },
  { id: 'anthropic-key', wrapped: true, what: 'clave de API de Anthropic', re: /(?<![A-Za-z0-9])sk-ant-[A-Za-z0-9_-]{20,512}/g },
  { id: 'aws-key', what: 'clave de AWS', re: /(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9])/g },
  { id: 'private-key', what: 'clave privada', re: /-----BEGIN [A-Z ]{0,40}PRIVATE KEY(?: BLOCK)?-----/g },
  {
    id: 'ipv4',
    what: 'dirección IPv4 pública',
    re: /(?<![\d.])\d{1,3}(?:\.\d{1,3}){3}(?!\d|\.\d)/g,
    check: (m, line) => {
      const ip = m[0]
        .split('.')
        .map((o) => String(Number(o)))
        .join('.');
      if (!isIPv4(ip) || !isSensitiveIPv4(ip)) return false;
      return !VERSION_CONTEXT.test(percentDecode(line.slice(Math.max(0, m.index - 40), m.index)));
    },
  },
  {
    id: 'ipv4-hostname',
    what: 'dirección IPv4 pública dentro de un nombre de host (c-203-0-113-7.isp…)',
    re: /(?<=[A-Za-z0-9]-|^|[^\d-])(?:\d{1,3}-){3}\d{1,3}(?=\.[A-Za-z])/g,
    check: (m) => {
      const ip = m[0]
        .split('-')
        .map((o) => String(Number(o)))
        .join('.');
      return isIPv4(ip) && isSensitiveIPv4(ip);
    },
  },
  {
    id: 'ipv6',
    what: 'dirección IPv6 pública',
    re: /(?<![0-9A-Za-z:_])(?:[0-9A-Fa-f]{1,4}:){1,7}(?::|(?::[0-9A-Fa-f]{1,4}){1,7}|[0-9A-Fa-f]{1,4})(?![0-9A-Za-z:_])/g,
    check: (m) => isIPv6(m[0]) && isSensitiveIPv6(m[0]),
  },
  {
    id: 'email',
    what: 'dirección de correo',
    // El lockfile trae metadatos públicos del registro npm (avisos de autores).
    skipPath: /(^|\/)package-lock\.json$/,
    re: /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,8}\.[A-Za-z]{2,24}(?![A-Za-z0-9-])/g,
    check: (m) => {
      const [local, domain] = [m[0].slice(0, m[0].lastIndexOf('@')).toLowerCase(), m[0].slice(m[0].lastIndexOf('@') + 1)];
      // Buzones de rol (no son de una persona) y direcciones noreply/de ejemplo.
      if (/^(?:git|noreply|no-reply|donotreply|security|support|abuse|privacy|postmaster|hostmaster|webmaster)$/.test(local)) return false;
      return !/(^|\.)users\.noreply\.github\.com$|(^|\.)example\.(com|org|net)$/i.test(domain);
    },
  },
  {
    id: 'windows-user-path',
    what: 'ruta de usuario de Windows',
    re: /(?:(?<![A-Za-z])[A-Za-z]:(?:\\\\|\\|\/)|(?<![A-Za-z0-9])\/[a-z]\/|(?<![A-Za-z0-9])[A-Za-z]--)Users(?:\\\\|\\|\/|-)(?![<%${]|(?:usuario|tu-?usuario|nombre|user|username|your-?user(?:name)?|public|default|runneradmin|all users)(?![A-Za-z0-9]))[^\\/\s"'<>`-]{1,64}/gi,
  },
  {
    id: 'unix-user-path',
    what: 'ruta de usuario de macOS/Linux/WSL',
    re: /(?<![A-Za-z0-9.:/_-])(?:\/mnt\/[a-z])?\/(?:Users|home)\/(?![<%${]|(?:Shared|runner|user|usuario|node|username|pptruser)(?![A-Za-z0-9]))[A-Za-z0-9._-]{1,64}/g,
  },
];

const WRAPPED_RULES = RULES.filter((r) => r.wrapped);

export function redact(value) {
  return `${value.slice(0, 6)}… (${value.length} car.)`;
}

function lineAt(text, index) {
  let line = 1;
  for (let i = text.indexOf('\n'); i !== -1 && i < index; i = text.indexOf('\n', i + 1)) line++;
  return line;
}

/**
 * Cookies y cabeceras en formato name/value, por objeto (aunque el JSON tenga
 * saltos de línea, claves en cualquier orden u objetos anidados), y las salidas
 * de PowerShell (Format-List «Name : …» / «Value : …» y @{name=…; value=…}).
 */
function nameValueFindings(text) {
  const findings = [];
  const seen = new Set();
  const add = (value, index) => {
    if (seen.has(value)) return;
    seen.add(value);
    const at = text.indexOf(value);
    findings.push({ rule: 'secret-name-value', what: 'cookie o cabecera con credencial (formato name/value)', line: lineAt(text, at === -1 ? index : at), excerpt: redact(value) });
  };
  const fieldOk = (name, value) => SECRET_FIELD_RE.test(name) && value.length >= 8 && isRealValue(value);
  const fullVariants = [...new Set([text, unescapeJs(text), percentDecode(unescapeJs(text))])];
  for (const variant of fullVariants) {
    // Objeto sin llaves internas, con name y value en cualquier orden.
    for (const m of variant.matchAll(/\{[^{}]{0,4000}\}/g)) {
      const obj = m[0];
      const name = /["']?name["']?\s*:\s*["']([^"']{1,80})["']/i.exec(obj)?.[1];
      const value = /["']?value["']?\s*:\s*["']([^"']{0,8192})["']/i.exec(obj)?.[1];
      if (name && value !== undefined && fieldOk(name, value)) add(value, m.index);
    }
    // name con nombre sensible y su value en los 2 KB siguientes (objetos anidados, logs, JSONL).
    for (const m of variant.matchAll(/["']?name["']?\s*:\s*["']([^"']{1,80})["']([\s\S]{0,2000}?)["']?value["']?\s*:\s*["']([^"']{0,8192})["']/gi)) {
      if (!m[2].includes('"name"') && fieldOk(m[1], m[3])) add(m[3], m.index);
    }
    // PowerShell: @{name=auth-token; value=…} (en los dos órdenes).
    for (const m of variant.matchAll(/@\{[^}]{0,2000}?\bname=([^;}\s]{1,80})[^}]{0,2000}?\bvalue=([^;}\s]{1,8192})/gi)) if (fieldOk(m[1], m[2])) add(m[2], m.index);
    for (const m of variant.matchAll(/@\{[^}]{0,2000}?\bvalue=([^;}\s]{1,8192})[^}]{0,2000}?\bname=([^;}\s]{1,80})/gi)) if (fieldOk(m[2], m[1])) add(m[1], m.index);
    // PowerShell Format-List: «Name : unique_id» y, unas líneas después, «Value : …».
    for (const m of variant.matchAll(/^[ \t]*Name[ \t]*:[ \t]*(\S{1,80})[ \t]*\r?$((?:\r?\n.*){0,6}?)\r?\n[ \t]*Value[ \t]*:[ \t]*(\S{1,8192})/gim)) {
      if (fieldOk(m[1], m[3])) add(m[3], m.index);
    }
  }
  // JSON válido: se recorre entero (claves en cualquier orden, objetos anidados y mapas nombre → valor).
  const trimmed = text.trimStart();
  if ((trimmed[0] === '{' || trimmed[0] === '[') && text.length < 64 * 1024 * 1024) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = undefined;
    }
    const walk = (node, depth) => {
      if (!node || typeof node !== 'object' || depth > 64) return;
      if (typeof node.name === 'string' && typeof node.value === 'string' && fieldOk(node.name, node.value)) add(node.value, 0);
      for (const [k, v] of Object.entries(node)) {
        if (typeof v === 'string' && SECRET_KEY_RE.test(k) && v.length >= 16 && isRealValue(v) && (isIdLike(v) || /%[0-9A-F]{2}/i.test(v))) add(v, 0);
        else walk(v, depth + 1);
      }
    };
    walk(parsed, 0);
  }
  return findings;
}

/** Líneas partidas por el ancho de la consola (Format-List, Out-File): se unen si acaban y empiezan en base64url. */
function wrappedLines(lines) {
  const out = [];
  for (let n = 0; n < lines.length - 1; n++) {
    let joined = lines[n];
    let k = n;
    while (k + 1 < lines.length && joined.length >= 60 && /[A-Za-z0-9_\-.=+/]$/.test(lines[k]) && /^[ \t]*[A-Za-z0-9_\-.+/]/.test(lines[k + 1]) && k - n < 64) {
      joined += lines[k + 1].trimStart();
      k++;
    }
    if (k > n) out.push({ line: n + 1, text: joined });
  }
  return out;
}

function applyRules(rules, input, line, seen, findings) {
  for (const variant of lineVariants(input)) {
    for (const rule of rules) {
      if (seen.has(rule.id)) continue;
      rule.re.lastIndex = 0;
      for (const match of variant.matchAll(rule.re)) {
        if (rule.check && !rule.check(match, variant)) continue;
        seen.add(rule.id);
        findings.push({ rule: rule.id, what: rule.what, line, excerpt: redact(match[0]) });
        break;
      }
    }
  }
}

/** Devuelve los hallazgos de un texto: [{ rule, what, line, excerpt }]. */
export function scanText(text, path = '') {
  const normalizedPath = path.replace(/\\/g, '/');
  const rules = RULES.filter((r) => !r.skipPath?.test(normalizedPath));
  const findings = [];
  const lines = text.split('\n');
  const seenByLine = lines.map(() => new Set()); // una entrada por regla y línea
  for (let n = 0; n < lines.length; n++) {
    applyRules(rules, lines[n], n + 1, seenByLine[n], findings);
    // Clave al final de una línea y valor en la siguiente (Prettier, YAML, pretty-print).
    if (n + 1 < lines.length && /[:=|]\s*$/.test(lines[n])) applyRules(rules, `${lines[n]} ${lines[n + 1].trimStart()}`, n + 1, seenByLine[n], findings);
  }
  for (const w of wrappedLines(lines)) applyRules(WRAPPED_RULES, w.text, w.line, seenByLine[w.line - 1], findings);
  return [...findings, ...nameValueFindings(text)];
}

function dedupe(findings) {
  const seen = new Set();
  return findings.filter((f) => {
    const key = `${f.rule}:${f.line}:${f.excerpt}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Escanea el contenido (Buffer) de un archivo según su tipo. */
export function scanBuffer(path, buf, depth = 0) {
  let entries = null;
  if (depth < 3) {
    try {
      entries = containerEntries(buf);
    } catch (err) {
      return [{ rule: 'contenedor', what: `archivo comprimido que no se pudo revisar (${err.message})`, line: 0, excerpt: '' }];
    }
  }
  if (entries) {
    return entries.flatMap((e) => scanBuffer(e.name, e.buf, depth + 1).map((f) => ({ ...f, line: 0, what: `${f.what} (dentro de ${e.name})` })));
  }
  if (BINARY_EXT.test(path)) {
    const magic = MAGIC.find((m) => m.ext.test(path));
    if (!magic || magic.ok(buf)) {
      // Binario auténtico: sus cadenas y bloques comprimidos (sin números de línea útiles).
      return dedupe(binaryTexts(path, buf).flatMap((t) => scanText(t, path))).map((f) => ({ ...f, line: 0, what: `${f.what} (dentro de un binario)` }));
    }
  }
  return dedupe(decodeTexts(buf).flatMap((t) => scanText(t, path)));
}

// ---------------------------------------------------------------------------
// Archivos, mensajes y CLI

function git(args, cwd) {
  return execFileSync('git', args, { encoding: 'buffer', maxBuffer: 256 * 1024 * 1024, cwd });
}

function listFiles(mode) {
  // --diff-filter=d: todo menos los borrados (incluye cambios de tipo, T).
  const args =
    mode === 'staged'
      ? ['diff', '--cached', '--name-only', '--diff-filter=d', '-z']
      : ['ls-files', '-z', '--cached', '--others', '--exclude-standard'];
  return git(args).toString('utf8').split('\0').filter(Boolean);
}

function scanPathAndContent(path, buf) {
  const report = [];
  const why = sensitivePath(path);
  if (why) report.push({ path, rule: 'ruta', what: why, line: 0, excerpt: '' });
  // El nombre también puede llevar datos (capturas/203.0.113.7-sesion.json). De una ruta
  // absoluta solo se revisa la parte relativa al proyecto: el resto es la máquina local.
  const rel = isAbsolute(path) ? relative(process.cwd(), path) : path;
  const shownPath = rel.startsWith('..') || isAbsolute(rel) ? basename(path) : rel;
  const nameFindings = scanText(shownPath);
  // Si el dato está en el nombre, la ruta tampoco se imprime entera.
  const printable = nameFindings.length ? `${dirname(shownPath)}/${redact(basename(shownPath))}` : path;
  for (const f of nameFindings) report.push({ path: printable, ...f, line: 0, what: `${f.what} (en el nombre del archivo)` });
  for (const f of scanBuffer(path, buf)) report.push({ path: printable, ...f });
  return report;
}

/** mode: 'staged' (índice), 'all' (disco; tolera borrados sin preparar) o 'files' (disco; todo error es fatal). */
export function scanFiles(mode, paths) {
  const report = [];
  let scanned = 0;
  for (const path of paths) {
    let buf;
    try {
      buf = mode === 'staged' ? git(['show', `:${path}`]) : readFileSync(path);
    } catch (err) {
      if (mode === 'all' && err.code === 'ENOENT') continue; // borrado sin preparar
      throw new Error(`no se pudo leer ${path}: ${err.code ?? err.message}`);
    }
    scanned++;
    report.push(...scanPathAndContent(path, buf));
  }
  return { report, scanned };
}

/**
 * Mensaje de commit. Se escanea todo, también las líneas que empiezan por «#»
 * (con -m o -F git las conserva), salvo lo que hay bajo la línea de tijeras que
 * añade `git commit -v` (el diff, que git descarta).
 */
export function scanCommitMessage(text) {
  // La línea de tijeras empieza por el carácter de comentario (por defecto «#», configurable).
  const scissors = text.search(/^\S{1,8} -{8,} >8 -{8,}$/m);
  return scanText(scissors === -1 ? text : text.slice(0, scissors));
}

const ZERO_SHA = /^0+$/;

/**
 * Hook pre-push: escanea los blobs, mensajes y autores de todos los commits (y
 * las etiquetas) que se van a subir. `remote`: nombre del remoto destino; lo ya
 * publicado se toma de sus ramas, no de las de cualquier remoto.
 */
export function scanPushRefs(stdinText, { cwd, remote } = {}) {
  const report = [];
  let scanned = 0;
  const commits = new Set();
  const published = remote ? [`--remotes=${remote}`] : ['--remotes'];
  for (const line of stdinText.split('\n').filter(Boolean)) {
    const [, localSha, , remoteSha] = line.trim().split(/\s+/);
    if (!localSha || ZERO_SHA.test(localSha)) continue; // borrado de una ref remota
    // Etiquetas anotadas, también las que apuntan a otras etiquetas.
    let object = localSha;
    for (let hops = 0; hops < 16 && git(['cat-file', '-t', object], cwd).toString().trim() === 'tag'; hops++) {
      const body = git(['cat-file', '-p', object], cwd).toString('utf8');
      for (const f of scanCommitMessage(body)) report.push({ path: `etiqueta ${object.slice(0, 7)}`, ...f });
      object = /^object ([0-9a-f]+)$/m.exec(body)?.[1] ?? object;
    }
    let list;
    try {
      // Rama que ya existe en el remoto: solo lo nuevo. Si no, todo lo que el remoto no tenga ya.
      if (!remoteSha || ZERO_SHA.test(remoteSha)) throw new Error('rama nueva');
      list = git(['rev-list', `${remoteSha}..${localSha}`], cwd);
    } catch {
      list = git(['rev-list', localSha, '--not', ...published], cwd);
    }
    for (const c of list.toString().split('\n').filter(Boolean)) commits.add(c);
  }
  for (const commit of commits) {
    // Mensaje, autor y committer (la misión exige la dirección noreply en el historial).
    for (const f of scanCommitMessage(git(['log', '-1', '--format=%an <%ae>%n%cn <%ce>%n%B', commit], cwd).toString('utf8'))) {
      report.push({ path: `mensaje o autor de ${commit.slice(0, 7)}`, ...f });
    }
    // -m: en un merge, lo que difiere de cada padre (incluye lo que introduce el propio merge).
    const files = [
      ...new Set(
        git(['diff-tree', '--root', '-m', '--no-commit-id', '--name-only', '-r', '--diff-filter=d', '-z', commit], cwd)
          .toString('utf8')
          .split('\0')
          .filter(Boolean),
      ),
    ];
    for (const path of files) {
      scanned++;
      for (const f of scanPathAndContent(path, git(['show', `${commit}:${path}`], cwd))) {
        report.push({ ...f, path: `${f.path} (${commit.slice(0, 7)})` });
      }
    }
  }
  return { report, scanned };
}

function print(report, scanned, unit = 'archivo(s)') {
  if (!report.length) {
    console.log(`secret-scan: ${scanned} ${unit} revisados, sin datos sensibles.`);
    return 0;
  }
  console.error(`secret-scan: ${report.length} posible(s) dato(s) sensible(s) en ${scanned} ${unit}:`);
  for (const r of report) {
    const where = r.line ? `${r.path}:${r.line}` : r.path;
    console.error(`  ${where}  [${r.rule}] ${r.what}${r.excerpt ? ` — ${r.excerpt}` : ''}`);
  }
  console.error('\nSanea esos valores (o saca el archivo del commit) y vuelve a intentarlo.');
  console.error('Si es un falso positivo, ajusta la regla en scripts/secret-scan-lib.mjs en un commit aparte.');
  return 1;
}

/** Punto de entrada de la CLI. Devuelve el código de salida; lanza ante uso incorrecto o error. */
export function run(args, stdin = () => readFileSync(0, 'utf8')) {
  const [first] = args;
  if (first === '--message') {
    if (args.length !== 2) throw new Error('uso: --message <archivo>');
    const report = scanCommitMessage(decodeTexts(readFileSync(args[1])).join('\n')).map((f) => ({ path: 'mensaje de commit', ...f }));
    return print(report, 1, 'mensaje(s)');
  }
  if (first === '--pre-push') {
    if (args.length > 2) throw new Error('uso: --pre-push [remoto]');
    const { report, scanned } = scanPushRefs(stdin(), { remote: args[1] });
    return print(report, scanned, 'archivo(s) de los commits a subir');
  }
  const unknown = args.find((a) => a.startsWith('-') && a !== '--staged' && a !== '--all');
  if (unknown) throw new Error(`opción desconocida: ${unknown}`);
  if (args.includes('--staged') || args.includes('--all')) {
    if (args.length !== 1) throw new Error('--staged y --all no admiten más argumentos');
  }
  const mode = args.includes('--all') ? 'all' : args.length && !args.includes('--staged') ? 'files' : 'staged';
  const paths = mode === 'files' ? args : listFiles(mode);
  const { report, scanned } = scanFiles(mode, paths);
  return print(report, scanned);
}
