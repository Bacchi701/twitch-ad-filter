import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync, deflateSync, gzipSync } from 'node:zlib';
import { scanBuffer, scanCommitMessage, scanFiles, scanPushRefs, scanText, sensitivePath } from '../../scripts/secret-scan-lib.mjs';

// Los valores "secretos" se construyen en tiempo de ejecución: si estuvieran
// escritos literalmente en este archivo, el propio hook de pre-commit lo bloquearía.
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const hex = (n) => Array.from({ length: n }, (_, i) => '0123456789abcdef'[(i * 7 + 3) % 16]).join('');
const alnum = (n) => Array.from({ length: n }, (_, i) => 'a1b2c3d4e5f6g7h8i9j0k'[(i * 5 + 1) % 21]).join('');
const BS = String.fromCharCode(92);
const JWT = 'eyJ' + 'hbGciOiJIUzI1NiJ9' + '.' + 'eyJ' + 'zdWIiOiIxMjM0NTY3ODkwIn0' + '.' + 'c2lnbmF0dXJl';
const IP = '151.101.' + '1.69'; // IP pública cualquiera (no de documentación ni un resolver DNS)
const b64 = (s) => Buffer.from(s).toString('base64');
const TW = 'X-TV-' + 'TWITCH-'; // partido para que el nombre del atributo no aparezca entero en este archivo
const attr = (name, value) => name + '="' + value + '"';
const ID19 = String(31415926535) + String(89793238); // ID de 19 cifras, construido en tiempo de ejecución
const SPARSE19 = '1' + '0'.repeat(9) + '3' + '0'.repeat(7) + '7';
const detects = (text) => scanText(text).length > 0;

describe('secret-scan: detecta valores sensibles', () => {
  test.each([
    ['JWT', 'X="' + JWT + '"'],
    ['JWT tras %22', 'x=%22' + JWT + '%22'],
    ['JWT tras guion bajo', 'rads_' + JWT],
    ['JWE', 'eyJ' + 'hbGciOiJSU0EtT0FFUCJ9' + '.' + 'a'.repeat(20) + '.' + 'b'.repeat(10) + '.' + 'c'.repeat(20) + '.' + 'd'.repeat(10)],
    ['sig=', 'https://usher.ttvnw.net/x.m3u8?sig=' + hex(40) + '&p=1'],
    ['sig= tras &amp;', 'a=1&amp;sig=' + hex(40)],
    ['sig= con %3d en minúsculas', 'u=x%3Fp%3D1%26sig%3d' + hex(40)],
    ['sig= doblemente codificado', 'u=x%253Fp%253D1%2526sig%253D' + hex(40)],
    ['sig= triplemente codificado', 'u=x%25253Fp%25253D1%252526sig%25253D' + hex(40)],
    ['sig= con entidad numérica', '?sig&#61;' + hex(40)],
    ['nauthsig=', '?nauth=REDACTED&nauthsig=' + hex(40)],
    ['"sig" en JSON', '{"sig":"' + hex(40) + '"}'],
    ['signature en JS', "signature: '" + hex(40) + "'"],
    ['signature= sin comillas', 'signature=' + hex(40)],
    ['sig en YAML', 'sig: ' + hex(40)],
    ['token= con JSON codificado', '?token=' + '%7B%22adblock%22%3Afalse%7D'],
    ['token= tras \\u0026', 'x' + BS + 'u0026token=%7B%22adblock%22'],
    ['token de acceso como JSON escapado', '{"value":"{' + BS + '"adblock' + BS + '":false}"}'],
    ['user_id del token', '{' + BS + '"user_id' + BS + '":' + '12345678' + '}'],
    ['accessToken=', 'accessToken=' + alnum(30)],
    ['play_session_id=', 'play_session_id=' + hex(32)],
    ['play_session_id con entidad hex', '?play_session_id&#x3D;' + hex(32)],
    ['play_session_id en JSON escapado', '{' + BS + '"play_session_id' + BS + '":' + BS + '"' + hex(32) + BS + '"}'],
    ['playSessionId', "playSessionId: '" + hex(32) + "'"],
    ['device_id', '"device_id":"' + alnum(32) + '"'],
    ['X-Device-Id', '"X-Device-Id": "' + alnum(32) + '"'],
    ['X-Device-Id tras \\r\\n escapado', '"headersText":"GET / HTTP/1.1' + BS + 'r' + BS + 'nX-Device-Id: ' + alnum(32) + BS + 'r' + BS + 'n"'],
    ['IPv4 pública', '"user_ip":"' + IP + '"'],
    ['IPv4 tras %22', 'ip=%22' + IP + '%22'],
    ['IPv4 tras palabra/', 'host/' + IP],
    ['IPv4 al final de una frase', 'La IP era ' + IP + '.'],
    ['IPv4 con ceros a la izquierda', 'ip ' + ['151', '101', '001', '069'].join('.')],
    ['IPv4 en un host', 'c-' + IP.replace(/\./g, '-') + '.hsd1.ca.comcast.net'],
    ['IPv4 en un host ec2', 'ec2-' + IP.replace(/\./g, '-') + '.eu-west-1.compute.amazonaws.com'],
    ['IPv4 tras srv:', 'srv:' + IP],
    ['IPv6 pública', 'ip=' + '2800:150:' + '1a:2b:3c:4d:5e:6f'],
    ['IPv6 comprimida', 'ip ' + '2001:4860' + '::8889'],
    ['Authorization OAuth', 'Authorization: OAuth ' + alnum(30)],
    ['Authorization en JSON escapado', '{' + BS + '"Authorization' + BS + '":' + BS + '"Bearer ' + alnum(40) + BS + '"}'],
    ['Authorization codificada', 'h=Authorization%3A%20OAuth%20' + alnum(30)],
    ['oauth: de IRC', 'PASS oauth:' + alnum(30)],
    ['cookie auth-token en una cabecera Cookie', 'Cookie: auth-token=' + alnum(30) + '; persistent=x'],
    ['cookie server_session_id', 'Cookie: server_session_id=' + hex(32)],
    ['cookie unique_id_durable en Set-Cookie', 'set-cookie: unique_id_durable=' + alnum(32) + '; Path=/'],
    ['cookie persistent codificada', 'Cookie: persistent=' + '12345678%3A%3A' + alnum(30)],
    ['cookie twilight-user', 'Cookie: twilight' + '-user=' + encodeURIComponent('{"authToken":"' + alnum(30) + '"}')],
    ['mapa de cookies', JSON.stringify({ 'auth-token': alnum(30) })],
    ['respuesta OAuth', JSON.stringify({ access_token: alnum(30), refresh_token: alnum(50), token_type: 'bearer' })],
    ['client_secret', 'client_secret=' + alnum(30)],
    ['local_copy_unique_id', JSON.stringify({ local_copy_unique_id: alnum(32) })],
    ['cookies.txt', '.twitch.tv\tTRUE\t/\tTRUE\t1790000000\tauth-token\t' + alnum(30)],
    ['Client-Integrity', 'Client-Integrity: ' + 'v4.public.' + 'eyJ' + 'x'.repeat(60)],
    ['cabecera de Kasada', JSON.stringify({ 'x-kpsdk-ct': 'A'.repeat(20) + alnum(60) })],
    ['RADS-TOKEN', 'X-TV-TWITCH-AD-RADS-TOKEN="' + 'q'.repeat(40) + '"'],
    ['SESSIONID', attr(TW + 'SESSIONID', ID19)],
    ['SESSIONID con muchos ceros', attr(TW + 'SESSIONID', SPARSE19)],
    ['AD-SESSION-ID', attr(TW + 'AD-AD-SESSION-ID', hex(32))],
    ['CLICK-BEACON-ID', attr(TW + 'AD-CLICK-BEACON-ID', 'click' + '1b2c3d4e-5f60-4a1b-8c2d-3e4f5a6b7c8d' + '_fake')],
    ['VIDEO-SESSION-ID de la maestra', '#EXT-X-TWITCH-INFO:NODE="video-edge-x",' + attr('VIDEO-SESSION' + '-ID', ID19)],
    ['SERVING-ID de la maestra', '#EXT-X-TWITCH-INFO:' + attr('SERVING' + '-ID', hex(32))],
    ['EXT-X-SESSION-DATA', '#EXT-X-SESSION-DATA:' + attr('DATA-ID', 'com.twitch.video-session' + '-id') + ',' + attr('VALUE', ID19)],
    ['token de /trigger/', 'https://pop.playlist.ttvnw.net/trigger/' + 'Ab9_-'.repeat(20)],
    ['token de /v1/segment/', 'https://x.cloudfront.hls.ttvnw.net/v1/segment/' + 'Cts9k'.repeat(30) + '.mp4'],
    ['dna=', 'x.mp4?dna=' + 'CkijQ'.repeat(12)],
    ['cuerpo base64 de CDP', JSON.stringify({ body: b64('#EXTM3U\n#EXT-X-TWITCH-INFO:USER-IP="' + IP + '",CLUSTER="x"\n'), base64Encoded: true })],
    ['correo personal', 'contacto: someone' + '@' + 'gmail.com'],
    ['ruta de Windows', 'C:' + BS + 'Users' + BS + 'Someone' + BS + 'Desktop'],
    ['ruta de Git Bash', '/c/Users/' + 'Someone/Desktop'],
    ['ruta de proyecto de Claude Code', 'projects/C--Users-' + 'Someone-Desktop-x'],
    ['ruta de macOS', 'at /Users/' + 'someone/proyecto/scripts/x.mjs:12'],
    ['ruta de WSL', '/mnt/c/Users/' + 'someone/proyecto'],
    ['clave privada', '-----BEGIN ' + 'RSA PRIVATE KEY-----'],
    ['token de GitHub', 'ghp_' + 'Ab1'.repeat(12)],
  ])('%s', (_name, text) => {
    expect(detects(text)).toBe(true);
  });

  test('valor en la línea siguiente a la clave (Prettier, YAML, pretty-print)', () => {
    expect(detects("const t = {\n  signature:\n    '" + hex(40) + "',\n}")).toBe(true);
    expect(detects('"X-Device-Id":\n  "' + alnum(32) + '"')).toBe(true);
  });

  test('cookies y cabeceras name/value con pretty-print o en cualquier orden', () => {
    const cookie = { name: 'auth-token', value: alnum(30), domain: '.twitch.tv', path: '/' };
    expect(scanText(JSON.stringify([cookie], null, 2)).length).toBeGreaterThan(0);
    const alphabetical = { domain: '.twitch.tv', name: 'persistent', path: '/', value: alnum(40) };
    expect(scanText(JSON.stringify([alphabetical])).length).toBeGreaterThan(0);
    expect(scanText(JSON.stringify([{ name: 'Authorization', value: 'Bearer ' + alnum(30) }], null, 2)).length).toBeGreaterThan(0);
    expect(scanText("const c = [{ name: 'X-Device-Id', value: '" + alnum(32) + "' }];").length).toBeGreaterThan(0);
  });

  test('los IDs de dispositivo aleatorios se detectan aunque no tengan cifras', () => {
    // Peor caso: 32 letras al azar, sin ninguna cifra. Deterministas, para que la prueba no sea aleatoria.
    const letters = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
    const ids = Array.from({ length: 2000 }, (_, i) =>
      Array.from(createHash('sha256').update(`id-${i}`).digest(), (b) => letters[b % letters.length]).join(''),
    );
    // Entre comillas (JSON, cabeceras de CDP como objeto): todos.
    expect(ids.filter((id) => !detects('"X-Device-Id": "' + id + '"'))).toEqual([]);
    // Sin comillas (headersText de CDP): al menos el 99 %.
    const missed = ids.filter((id) => !detects('X-Device-Id: ' + id)).length;
    expect(missed / ids.length).toBeLessThan(0.01);
  });

  test('un nombre de variable sin comillas no se toma por un ID', () => {
    expect(scanText('deviceId: generateSessionIdentifierForPlayback, sessionId: MakeDeviceIdentifierFromRandomBytes')).toEqual([]);
  });

  test('informa la línea y nunca el valor completo', () => {
    const [finding] = scanText(`línea 1\nlínea 2\nX="${JWT}"\n`);
    expect(finding.line).toBe(3);
    expect(finding.excerpt).not.toContain(JWT.slice(6));
  });
});

describe('secret-scan: no marca menciones ni valores ficticios', () => {
  test.each([
    ['marcadores', '?sig=REDACTED&token=REDACTED&nauthsig=REDACTED'],
    ['valores a ceros (convención de saneado)', '?sig=' + '0'.repeat(40) + '&play_session_id=' + '0'.repeat(32)],
    ['IDs y firma a ceros en JSON', '{"device_id":"' + '0'.repeat(32) + '","user_ip":"192.0.2.1","signature":"' + '0'.repeat(40) + '"}'],
    ['cabecera a ceros', '"X-Device-Id": "' + '0'.repeat(32) + '"'],
    ['token saneado', '?token=%7B%22adblock%22%3Afalse%2C%22device_id%22%3A%22REDACTED%22%2C%22user_ip%22%3A%22192.0.2.1%22%7D&sig=REDACTED'],
    ['código que nombra parámetros', "url.searchParams.set('token', t); url.searchParams.set('sig', s); if (url.includes('token=%7B')) {}"],
    ['plantillas', 'const u = `${base}?sig=${sig}&token=${encodeURIComponent(token)}`;'],
    ['play_session_id generado', "params.set('play_session_id', randomHex(32)); const play_session_id = gen();"],
    ['identificadores de código', 'sessionId: generateSessionIdentifierForPlayback(), deviceId: makeDeviceIdentifier()'],
    ['credenciales leídas del entorno', 'const access_token = process.env.TWITCH_ACCESS_TOKEN;'],
    ['token simulado de las pruebas', "{ value: '{\"channel\":\"streamer\",\"player_type\":\"site\"}', signature: 'mock-sig' }"],
    ['name/value saneados', '[{"name":"Authorization","value":"OAuth REDACTED"},{"name":"Client-Integrity","value":"v4.public.REDACTED"},{"name":"auth-token","value":"<token>"}]'],
    ['IPs locales, privadas y de documentación', 'servidor 192.0.2.10, local 127.0.0.1, privada 10.0.0.1, 192.168.1.20, ip-10-0-0-1.ec2.internal'],
    ['resolvers DNS públicos', 'Comprueba la red con ping 1.1.1.1 o 8.8.8.8'],
    ['versiones de un user-agent', 'Mozilla/5.0 AppleWebKit/537.36 Chrome/137.0.0.0 Safari/537.36 Version/17.4.1.2'],
    ['user-agent codificado', encodeURIComponent('Mozilla/5.0 Chrome/137.0.7151.68 Safari/537.36 Edg/137.0.3296.83')],
    ['versión de 4 partes en un manifest', '  "version": "1.2.3.4",'],
    ['versión mencionada en prosa', 'Probado en Chrome 137.0.0.0'],
    ['IPv6 de documentación y locales', 'ipv6 2001:db8::1 y ::1 y fe80::1234:5678'],
    ['CSS', 'a::before { content: ""; } .x::-webkit-scrollbar {}'],
    ['fechas y horas', '#EXT-X-PROGRAM-DATE-TIME:2026-08-17T16:24:33.123Z y 12:34:56 y 2026-10-03-12.log'],
    ['cabecera construida en código', "headers.Authorization = 'OAuth ' + token; { Authorization: `OAuth ${t}` }"],
    ['OAuth de relleno', 'Authorization: OAuth ' + 'x'.repeat(30)],
    ['correos de rol y noreply', 'git@github.com:o/r.git, noreply@github.com, Alguien <12345678+alguien@users.noreply.github.com>'],
    ['línea Co-Authored-By', 'Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>'],
    ['rutas con marcador', 'C:' + BS + 'Users' + BS + '<usuario>' + BS + 'x, C:' + BS + 'Users' + BS + 'TuUsuario' + BS + 'x, C:' + BS + 'Users' + BS + 'runneradmin' + BS + 'x, /home/runner/work, /Users/Shared'],
    ['URL con /home/', 'https://example.com/home/page'],
    ['OID y versiones', 'oid 1.2.840.113549.1.1.1, version 4.0.0, v1.0.0-legacy'],
    ['texto de la misión', 'bloquea si encuentra JWT, `sig=`, `token=`, `play_session_id`, IPs o cabeceras `Authorization`'],
    [
      'IDs ficticios del fixture',
      'X-TV-TWITCH-SESSIONID="0000000000000000000",X-TV-TWITCH-AD-AD-SESSION-ID="00000000000000000000000000000000",X-TV-TWITCH-AD-CLICK-BEACON-ID="click00000000-0000-0000-0000-000000000000_fake",X-TV-TWITCH-AD-RADS-TOKEN="REDACTED"',
    ],
    ['marcadores en atributos HLS', 'X-TV-TWITCH-SESSIONID="<id>", X-TV-TWITCH-SESSIONID="xxxx", X-TV-TWITCH-AD-RADS-TOKEN="<JWT firmado por Twitch>"'],
    ['URLs saneadas', 'https://pop00.playlist.ttvnw.net/trigger/REDACTED https://000000000000.j.cloudfront.hls.ttvnw.net/v1/segment/REDACTED.mp4?dna=REDACTED'],
    ['prefijos truncados', "'https://d1m7jfoe9zdc1j.cloudfront.net/v1/segment/CogHSJ7sAbCdEfGh.ts' /v1/playlist/CsQBxYz.m3u8"],
    ['base64 de datos binarios', JSON.stringify({ body: randomBytes(300).toString('base64'), base64Encoded: true })],
    ['integrity de npm', '"integrity": "sha512-' + randomBytes(64).toString('base64') + '"'],
  ])('%s', (_name, text) => {
    expect(scanText(text)).toEqual([]);
  });

  test('el lockfile puede traer correos públicos de autores de paquetes', () => {
    expect(scanText('"deprecated": "contact someone' + '@' + 'izs.me"', 'package-lock.json')).toEqual([]);
  });
});

describe('secret-scan: codificaciones y binarios', () => {
  const pngChunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    return Buffer.concat([len, Buffer.from(type, 'latin1'), data, Buffer.alloc(4)]);
  };
  const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  test.each([
    ['UTF-16LE con BOM', 'salida.txt', () => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('token: ' + JWT, 'utf16le')])],
    ['UTF-16LE sin BOM', 'salida.txt', () => Buffer.from('a=1\nX="' + JWT + '"\n', 'utf16le')],
    ['UTF-16BE con BOM', 'salida.txt', () => Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from('X="' + JWT + '"', 'utf16le').swap16()])],
    [
      'UTF-32LE con BOM',
      'salida.txt',
      () => {
        const text = 'X="' + JWT + '"';
        const out = Buffer.alloc(4 + text.length * 4);
        out.writeUInt32LE(0x0000feff, 0);
        for (let i = 0; i < text.length; i++) out.writeUInt32LE(text.charCodeAt(i), 4 + i * 4);
        return out;
      },
    ],
    ['UTF-8 seguido de UTF-16LE (>> de PowerShell)', 'salida.txt', () => Buffer.concat([Buffer.from('a'.repeat(6000) + '\n'), Buffer.from('?sig=' + hex(40), 'utf16le')])],
    ['texto disfrazado de .png', 'x.png', () => Buffer.from('X="' + JWT + '"')],
    ['PNG con tEXt', 'y.png', () => Buffer.concat([PNG_SIG, pngChunk('tEXt', Buffer.from('Comment\0' + JWT))])],
    ['PNG con zTXt comprimido', 'z.png', () => Buffer.concat([PNG_SIG, pngChunk('zTXt', Buffer.concat([Buffer.from('Comment\0\0'), deflateSync('X="' + JWT + '"')]))])],
    ['PDF con stream comprimido', 'informe.pdf', () => Buffer.concat([Buffer.from('%PDF-1.7\n1 0 obj\n<< /Filter /FlateDecode >>\nstream\n'), deflateSync('?sig=' + hex(40)), Buffer.from('\nendstream\n')])],
  ])('%s', (_name, path, make) => {
    expect(scanBuffer(path, make()).length).toBeGreaterThan(0);
  });

  test('un byte NUL suelto (como en src/worker/payload.js) no impide detectar', () => {
    expect(scanBuffer('a.js', Buffer.from("const x = '\0x'; const y = '" + IP + "';")).length).toBeGreaterThan(0);
  });
});

describe('secret-scan: mensajes de commit', () => {
  test('detecta una URL firmada en el mensaje', () => {
    expect(scanCommitMessage('fix: algo\n\nURL: https://x/y?sig=' + hex(40)).length).toBeGreaterThan(0);
  });

  test('también revisa las líneas que empiezan por # (git commit -m las conserva)', () => {
    expect(scanCommitMessage('fix: nuevo DATERANGE\n\n#EXT-X-TWITCH-INFO:USER-IP="' + IP + '"').length).toBeGreaterThan(0);
  });

  test('ignora el diff que añade git commit -v bajo la línea de tijeras', () => {
    const msg = 'fix: sanea la URL\n# ------------------------ >8 ------------------------\ndiff --git a/x b/x\n-https://usher/x?sig=' + hex(40);
    expect(scanCommitMessage(msg)).toEqual([]);
  });
});

describe('secret-scan: rutas que nunca se versionan', () => {
  test.each([
    '.env',
    '.envrc',
    'config/.env.local',
    'eval/raw/cap.json',
    'Eval/Raw/x.m3u8',
    'eval/20261003/run.raw.json',
    'eval/20261003/run.sensitive.json',
    'x.har',
    'capture.har.json',
    'k.pem',
    'x.crx',
    'capturas.zip',
    'log.txt.gz',
    '.claude/settings.local.json',
    'CLAUDE.local.md',
    'cookies.txt',
    'export/Cookies',
    'perfil/Default/Login Data',
    'perfil/Default/Local Storage/leveldb/000003.log',
    '.chrome-profile-1/Default/Preferences',
    'storageState.json',
    '.netrc',
    '.git-credentials',
    'perfil.heapsnapshot',
  ])('%s', (p) => {
    expect(sensitivePath(p)).not.toBeNull();
  });

  test.each(['.env.example', 'src/core/m3u8.js', 'tests/fixtures/x.m3u8', '.claude/settings.json', 'CLAUDE.md', 'src/cookie-banner.js', 'eval/results/20261003-120000.json', 'tests/fixtures/twitch-cookies-redacted.json', 'tests/fixtures/gql/auth.json'])(
    '%s está permitida',
    (p) => {
      expect(sensitivePath(p)).toBeNull();
    },
  );
});

describe('secret-scan: rendimiento con entradas patológicas', () => {
  test.each([
    ['letras sin fin', () => 'a'.repeat(2_000_000)],
    ['X-TV-TWITCH- repetido', () => 'X-TV-TWITCH-'.repeat(100_000)],
    ['Authorization con espacios', () => 'Authorization:' + ' '.repeat(200_000) + 'x'],
    ['base64 aleatorio en una línea', () => randomBytes(1_500_000).toString('base64')],
  ])('%s', (_name, make) => {
    const start = process.hrtime.bigint();
    scanText(make());
    expect(Number(process.hrtime.bigint() - start) / 1e6).toBeLessThan(10_000);
  });
});

describe('secret-scan: la CLI', () => {
  const cli = resolve(root, 'scripts/secret-scan.mjs');
  const run = (args, opts = {}) => spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: 'utf8', ...opts });
  let dir;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'secret-scan-'));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test('sale con 1 ante un hallazgo, sin imprimir el valor, y con 0 si está limpio', () => {
    const dirty = join(dir, 'captura.m3u8');
    writeFileSync(dirty, `#EXTM3U\nX="${JWT}"\n`);
    const r = run([dirty]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('[jwt]');
    expect(r.stderr).not.toContain(JWT);
    expect(run([resolve(root, 'tests/fixtures/twitch-preroll-real.m3u8')]).status).toBe(0);
  });

  test.each([
    ['un archivo que no existe', ['no-existe.m3u8']],
    ['una opción mal escrita', ['--stagged']],
    ['--message sin archivo', ['--message']],
  ])('sale con 2 (bloquea) ante %s', (_name, args) => {
    expect(run(args).status).toBe(2);
  });

  test('pre-push: escanea los commits que se van a subir aunque no pasaran por el pre-commit', () => {
    const repo = join(dir, 'repo');
    const g = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
    execFileSync('git', ['init', '-q', '-b', 'main', repo]);
    g('config', 'user.name', 'Prueba');
    g('config', 'user.email', 'prueba@example.com');
    writeFileSync(join(repo, 'limpio.txt'), 'hola\n');
    g('add', '.');
    g('commit', '-q', '-m', 'limpio');
    const clean = g('rev-parse', 'HEAD').trim();
    writeFileSync(join(repo, 'captura.m3u8'), `X="${JWT}"\n`);
    g('add', '.');
    g('commit', '-q', '-m', 'con secreto');
    const dirty = g('rev-parse', 'HEAD').trim();
    const zero = '0'.repeat(40);
    expect(scanPushRefs(`refs/heads/main ${clean} refs/heads/main ${zero}\n`, { cwd: repo }).report).toEqual([]);
    const { report } = scanPushRefs(`refs/heads/main ${dirty} refs/heads/main ${clean}\n`, { cwd: repo });
    expect(report.map((f) => f.rule)).toContain('jwt');
  });
});

// Casos que encontró la tercera revisión adversarial (2026-10-03).
describe('secret-scan: casos de la tercera ronda', () => {
  const makeZip = (name, content) => {
    const data = deflateRawSync(Buffer.from(content));
    const nameBuf = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(content.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(content.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(0, 42); // la cabecera local está al principio
    const cdOffset = local.length + nameBuf.length + data.length;
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(1, 8);
    eocd.writeUInt16LE(1, 10);
    eocd.writeUInt32LE(central.length + nameBuf.length, 12);
    eocd.writeUInt32LE(cdOffset, 16);
    return Buffer.concat([local, nameBuf, data, central, nameBuf, eocd]);
  };

  test.each([
    ['BOM UTF-8 y un tramo UTF-16LE añadido con >>', () => Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('hola\n'), Buffer.from('?sig=' + hex(40), 'utf16le')])],
    ['BOM UTF-16LE y un tramo UTF-8 añadido desde Git Bash', () => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('hola\n', 'utf16le'), Buffer.from('?sig=' + hex(40))])],
    ['xlsx (ZIP) con una URL firmada dentro', () => makeZip('xl/sharedStrings.xml', '<t>https://usher.ttvnw.net/x.m3u8?sig=' + hex(40) + '</t>')],
    ['gzip con cualquier extensión', () => gzipSync(Buffer.from('?play_session_id=' + hex(32)))],
  ])('%s', (_name, make) => {
    expect(scanBuffer('docs/informes/metricas.xlsx', make()).length).toBeGreaterThan(0);
  });

  test.each([
    ['cookie de «Copy as PowerShell»', '$session.Cookies.Add((New-Object System.Net.Cookie("auth-token", "' + alnum(30) + '", "/", ".twitch.tv")))'],
    ['searchParams.set con un valor capturado', "url.searchParams.set('sig', '" + hex(40) + "')"],
    ['headers.set con un valor capturado', "headers.set('X-Device-Id', '" + alnum(32) + "')"],
    ['URLSearchParams con pares', "new URLSearchParams([['play_session_id', '" + hex(32) + "']])"],
    ['JSON de los DATERANGE del parser', JSON.stringify([{ [TW + 'SESSIONID']: ID19 }, { [TW + 'AD-AD-SESSION-ID']: hex(32) }])],
    ['Format-List de PowerShell', 'Name      : unique_id\nPath      : /\nPort      :\nSecure    : True\nValue     : ' + alnum(32)],
    ['objeto interpolado de PowerShell', '@{name=auth-token; value=' + alnum(32) + '; domain=.twitch.tv}'],
    ['Format-Table de PowerShell', 'X-Device-Id      ' + alnum(32)],
    ['Format-List con relleno largo', 'sig' + ' '.repeat(24) + ': ' + hex(40)],
    ['JWT partido por el ancho de la consola', 'rads : ' + ('eyJ' + 'A'.repeat(57) + '.eyJ' + 'B'.repeat(300) + '.' + 'C'.repeat(200)).match(/.{1,110}/g).join('\n       ')],
    ['Markdown con comillas invertidas', '- `sig`: `' + hex(40) + '`'],
    ['tabla Markdown', '| X-Device-Id | ' + alnum(32) + ' |'],
    ['TSV', 'sig\t' + hex(40)],
    ['XML', '<sig>' + hex(40) + '</sig>'],
    ['inspect de URLSearchParams', "URLSearchParams { 'sig' => '" + hex(40) + "' }"],
    ['credencial sk-ant de Anthropic', ['ANTHROPIC', 'API', 'KEY'].join('_') + '=' + 'sk-ant-' + 'api03-' + alnum(90)],
    ['auth_token de PubSub', JSON.stringify({ type: 'LISTEN', data: { auth_token: alnum(30) } })],
    ['cookie de Kasada', JSON.stringify([{ name: 'KP_UIDz', value: alnum(80) }])],
    ['video_session_id', JSON.stringify({ video_session_id: ID19 })],
    ['device-id con guion', JSON.stringify({ 'device-id': alnum(32) })],
    ['cookie con objeto anidado en una línea de log', 'cookie ' + JSON.stringify({ name: 'unique_id', value: alnum(32), domain: '.twitch.tv', partitionKey: { sourceOrigin: 'https://twitch.tv' } })],
  ])('%s', (_name, text) => {
    expect(detects(text)).toBe(true);
  });

  test.each([
    ['token saneado con nulls e IP de documentación', JSON.stringify({ value: JSON.stringify({ adblock: false, device_id: null, player_type: 'embed', user_id: null, user_ip: '192.0.2.1' }), signature: '0'.repeat(40) })],
    ['URL de usher saneada con ceros', '?token=' + encodeURIComponent(JSON.stringify({ adblock: false, device_id: '0'.repeat(32), user_ip: '192.0.2.1' })) + '&sig=' + '0'.repeat(40) + '&play_session_id=' + '0'.repeat(32)],
    ['versiones de 4 partes en prosa', 'Publicada la v2.0.1.3; probado con la versión 2.0.1.3 y Firefox ESR (128.0.1.2)'],
    ['IPv6 de documentación nueva (RFC 9637)', 'ip 3fff:1234:5678::1'],
    ['usuario de la imagen Docker de Puppeteer', '/home/pptruser/.cache/puppeteer'],
    ['buzón de rol de terceros', 'security@twitch.tv'],
    ['set() con una variable', "url.searchParams.set('sig', sig); headers.set('X-Device-Id', deviceId);"],
  ])('%s no se marca', (_name, text) => {
    expect(scanText(text)).toEqual([]);
  });

  test('las tijeras con otro carácter de comentario también cortan el diff', () => {
    const msg = 'fix: sanea\n; ------------------------ >8 ------------------------\ndiff --git a/x b/x\n-https://usher/x?sig=' + hex(40);
    expect(scanCommitMessage(msg)).toEqual([]);
  });

  test('un dato en el nombre del archivo no se imprime entero', () => {
    const dir = mkdtempSync(join(tmpdir(), 'secret-scan-nombre-'));
    try {
      const file = join(dir, IP + '-sesion.json');
      writeFileSync(file, '{}');
      const { report } = scanFiles('files', [file]);
      expect(report.length).toBeGreaterThan(0);
      expect(JSON.stringify(report)).not.toContain(IP);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('pre-push en un repositorio temporal', () => {
    let dir;
    let g;
    beforeAll(() => {
      dir = mkdtempSync(join(tmpdir(), 'secret-scan-push-'));
      execFileSync('git', ['init', '-q', '-b', 'main', dir]);
      g = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
      g('config', 'user.name', 'Prueba');
      g('config', 'user.email', 'prueba@example.com');
      writeFileSync(join(dir, 'a.txt'), 'a\n');
      g('add', '.');
      g('commit', '-q', '-m', 'base');
    });
    afterAll(() => rmSync(dir, { recursive: true, force: true }));
    const zero = '0'.repeat(40);

    test('revisa lo que introduce un merge hecho con commit-tree', () => {
      const base = g('rev-parse', 'HEAD');
      writeFileSync(join(dir, 'secreto.txt'), '?sig=' + hex(40) + '\n');
      g('add', 'secreto.txt');
      const tree = g('write-tree');
      g('reset', '-q', 'HEAD', '--', 'secreto.txt');
      rmSync(join(dir, 'secreto.txt'));
      const merge = g('commit-tree', tree, '-p', base, '-p', base, '-m', 'merge');
      const { report } = scanPushRefs(`refs/heads/x ${merge} refs/heads/x ${zero}\n`, { cwd: dir });
      expect(report.map((f) => f.rule)).toContain('sig');
    });

    test('revisa el correo del autor', () => {
      const personal = 'someone' + '@' + 'gmail.com';
      execFileSync('git', ['-C', dir, '-c', 'user.email=' + personal, 'commit', '-q', '--allow-empty', '-m', 'limpio']);
      const head = g('rev-parse', 'HEAD');
      const { report } = scanPushRefs(`refs/heads/main ${head} refs/heads/main ${zero}\n`, { cwd: dir });
      expect(report.map((f) => f.rule)).toContain('email');
    });

    test('revisa las etiquetas anotadas que apuntan a otras etiquetas', () => {
      g('tag', '-a', 'interna', '-m', 'URL ?sig=' + hex(40), 'HEAD');
      g('tag', '-a', 'externa', '-m', 'limpia', 'interna');
      const outer = g('rev-parse', 'externa');
      const { report } = scanPushRefs(`refs/tags/externa ${outer} refs/tags/externa ${zero}\n`, { cwd: dir });
      expect(report.map((f) => f.rule)).toContain('sig');
    });
  });
});
