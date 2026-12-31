/**
 * Servidor que reproduce la mecánica HLS de Twitch en local.
 *
 * Por qué no se prueba contra twitch.tv real: un test contra producción no es
 * determinista (los anuncios dependen de la cuenta, la región y la hora), es
 * lento y depende de terceros. Este servidor emite la misma forma de
 * manifiesto, con anuncios controlados, de modo que las aserciones sobre
 * continuidad, bitrate y filtrado son reproducibles.
 *
 * Línea temporal: el segmento k (1 s) es el k-ésimo desde que arrancó el
 * servidor; su *g* (secuencia global de directo) es k. Las listas de site
 * llevan los anuncios como Twitch: título `Amazon|…`, DATERANGE
 * `twitch-stitched-ad` y `DISCONTINUITY`, y la `EXT-X-TWITCH-LIVE-SEQUENCE`
 * posicional delante del primer segmento de directo. La alternativa (la que
 * pide la extensión con token propio) es limpia, con `MEDIA-SEQUENCE` = *g*.
 *
 * Rutas:
 *   GET  /                                   Reproductor falso: un Worker de blob
 *                                            que pide la maestra y las listas.
 *                                            ?quality= ?ads=always ?preroll=<s>
 *                                            ?masterOnPage=1 ?spy=1 ?hevc=1
 *   GET  /workers                            Página que crea workers que la
 *                                            extensión no debe tocar.
 *   GET  /api/(v2/)channel/hls/:canal.m3u8   Maestra (usher). Con `sig`, la de
 *                                            la alternativa.
 *   GET  /video-weaver/v1/playlist/:q.m3u8   Lista de site.
 *   GET  /clean/v1/playlist/:q.m3u8          Lista de la alternativa.
 *   POST /gql                                PlaybackAccessToken.
 *   GET  /__config?noBackup=0|1&altDown=0|1  Escenario de la alternativa.
 *   GET  /__state                            Estado interno para las aserciones.
 */

import { createServer } from 'node:http';
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const SEGMENT_DURATION = 1; // s — acelera el ciclo respecto de los 2 s reales
const WINDOW = 6;

/** Variantes de la maestra: su STABLE-VARIANT-ID coincide en site y en la alternativa. */
const VARIANTS = [
  { id: 'chunked', name: '1080p60 (source)', bandwidth: 6000000, codecs: 'avc1.64002A,mp4a.40.2', resolution: '1920x1080', fps: '60.000' },
  { id: '720p60', name: '720p60', bandwidth: 3000000, codecs: 'avc1.4D402A,mp4a.40.2', resolution: '1280x720', fps: '60.000' },
  { id: '480p30', name: '480p', bandwidth: 1400000, codecs: 'avc1.4D401F,mp4a.40.2', resolution: '852x480', fps: '30.000' },
];

/**
 * Calidad 2K en HEVC que solo trae la maestra de site con `hevc=1`: la
 * alternativa (H.264) no tiene pareja para ella, como se sospecha en los
 * registros de uso real.
 */
const HEVC_RUNG = { id: '1440p60', name: '1440p60', bandwidth: 9000000, codecs: 'hev1.1.6.L150.90,mp4a.40.2', resolution: '2560x1440', fps: '60.000' };

/**
 * Puerto fijo: el origen del servidor se compila dentro del bundle de pruebas
 * (`E2E=1`), así que debe coincidir con `E2E_PORT` de `rollup.config.mjs`.
 */
export const MOCK_PORT = 8899;

/**
 * @param {string} host  Origen + prefijo (`…/video-weaver` o `…/clean`).
 * @param {string} query Consulta que llevan las URIs de variante ('' o '?…').
 * @param {{hevc?:boolean}} [opts] `hevc`: añade delante la calidad 2K en HEVC.
 */
function masterPlaylist(host, query, { hevc = false } = {}) {
  const lines = ['#EXTM3U', '#EXT-X-TWITCH-INFO:NODE="video-weaver.mock",CLUSTER="mock"'];
  for (const v of hevc ? [HEVC_RUNG, ...VARIANTS] : VARIANTS) {
    lines.push(
      `#EXT-X-MEDIA:TYPE=VIDEO,GROUP-ID="${v.id}",NAME="${v.name}",AUTOSELECT=YES,DEFAULT=YES`,
      `#EXT-X-STREAM-INF:BANDWIDTH=${v.bandwidth},CODECS="${v.codecs}",RESOLUTION=${v.resolution},VIDEO="${v.id}",FRAME-RATE=${v.fps},STABLE-VARIANT-ID="${v.id}",IVS-NAME="${v.id}"`,
      `${host}/v1/playlist/${v.id}.m3u8${query}`,
    );
  }
  lines.push('');
  return lines.join('\n');
}

/**
 * @param {Object} [opts]
 * @param {number} [opts.adEverySeconds] Periodo del ciclo de mid-rolls (páginas sin `ads` ni `preroll`).
 * @param {number} [opts.adDuration]     Duración de cada mid-roll (s).
 * @param {number} [opts.port]           Con 0, el sistema elige un puerto libre.
 * @returns {Promise<{url:string, port:number, close:()=>Promise<void>, state:Object}>}
 */
export async function startMockTwitch({ adEverySeconds = 10, adDuration = 4, port = MOCK_PORT } = {}) {
  const startedAt = Date.now();
  /** Puerto real: se conoce al empezar a escuchar (puede haberse pedido el 0). */
  let boundPort = port;
  const state = {
    masterRequests: 0,
    mediaRequests: 0,
    tokenRequests: 0,
    /** Peticiones a la maestra de la alternativa (con token propio). */
    altMasterRequests: 0,
    /** playerTypes que han pedido token: el filtro debe usar uno alternativo. */
    playerTypes: [],
    /** Calidades pedidas en la ruta de la señal limpia, en orden. */
    backupQualities: [],
    /**
     * La señal "limpia" también trae publicidad: Twitch inserta anuncios
     * también en el `playerType` alternativo y el filtro se queda sin salida.
     */
    noBackup: false,
    /** GQL responde 503: no hay alternativa de ningún tipo. */
    altDown: false,
  };

  const pdt = (k) => new Date(startedAt + k * SEGMENT_DURATION * 1000).toISOString();
  /** Índice global del primer segmento de la ventana actual. */
  const currentIndex = () => Math.floor((Date.now() - startedAt) / 1000 / SEGMENT_DURATION);

  /** ¿Es anuncio el segmento k de site con este escenario? */
  function siteIsAd(k, scenario) {
    if (scenario.always) return true;
    if (scenario.prerollEnd) return startedAt + k * SEGMENT_DURATION * 1000 < scenario.prerollEnd;
    const elapsed = k * SEGMENT_DURATION;
    return elapsed % adEverySeconds < adDuration && elapsed > adEverySeconds / 2;
  }

  /**
   * @param {{host:string, quality:string, clean:boolean, scenario:Object}} o
   */
  function mediaPlaylist({ host, quality, clean, scenario }) {
    const idx = currentIndex();
    const isAd = (k) => (clean ? state.noBackup : siteIsAd(k, scenario));
    // site: contador local propio cuando la sesión empezó con pre-roll.
    const mediaSequence = !clean && scenario.k0 !== null ? Math.max(0, idx - scenario.k0) : idx;
    const lines = ['#EXTM3U', '#EXT-X-VERSION:3', `#EXT-X-TARGETDURATION:${Math.max(2, SEGMENT_DURATION)}`, `#EXT-X-MEDIA-SEQUENCE:${mediaSequence}`];
    if (!isAd(idx)) lines.push(`#EXT-X-TWITCH-LIVE-SEQUENCE:${idx}`);
    lines.push('#EXT-X-TWITCH-ELAPSED-SECS:120.000', '#EXT-X-TWITCH-TOTAL-SECS:126.000');
    for (let i = 0; i < WINDOW; i++) {
      const k = idx + i;
      const ad = isAd(k);
      const prevAd = i > 0 && isAd(k - 1);
      if (ad && (i === 0 || !prevAd)) {
        let start = k;
        while (start > k - 200 && isAd(start - 1)) start--;
        let end = k;
        while (end < k + 200 && isAd(end + 1)) end++;
        lines.push(
          '#EXT-X-DISCONTINUITY',
          `#EXT-X-DATERANGE:ID="stitched-ad-${start}",CLASS="twitch-stitched-ad",START-DATE="${pdt(start)}",` +
            `DURATION=${((end - start + 1) * SEGMENT_DURATION).toFixed(3)},X-TV-TWITCH-AD-POD-LENGTH="1",` +
            `X-TV-TWITCH-AD-ROLL-TYPE="${scenario.prerollEnd || scenario.always ? 'PREROLL' : 'MIDROLL'}"`,
        );
      } else if (!ad && prevAd) {
        lines.push('#EXT-X-DISCONTINUITY', `#EXT-X-TWITCH-LIVE-SEQUENCE:${k}`);
      }
      lines.push(`#EXT-X-PROGRAM-DATE-TIME:${pdt(k)}`);
      lines.push(`#EXTINF:${SEGMENT_DURATION.toFixed(3)},${ad ? 'Amazon|000001000000000001' : 'live'}`);
      lines.push(ad ? `${host}/v1/segment/${quality}-amzn_ad_${k}.ts` : `${host}/v1/segment/${quality}_${k}.ts`);
    }
    lines.push('');
    return lines.join('\n');
  }

  const server = createServer((req, res) => {
    const url = new URL(req.url, `http://localhost`);
    const origin = `http://localhost:${boundPort}`;
    const send = (status, type, body) => {
      res.writeHead(status, {
        'Content-Type': type,
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': '*',
      });
      res.end(body);
    };

    if (req.method === 'OPTIONS') return send(204, 'text/plain', '');

    if (url.pathname === '/') return send(200, 'text/html; charset=utf-8', PLAYER_PAGE);
    if (url.pathname === '/workers') return send(200, 'text/html; charset=utf-8', WORKERS_PAGE);
    if (url.pathname === '/worker-script.js') {
      return send(200, 'text/javascript', WORKER_REPORT_SCRIPT);
    }

    // Interruptores de escenario para las pruebas (solo los que se pasan).
    if (url.pathname === '/__config') {
      if (url.searchParams.has('noBackup')) state.noBackup = url.searchParams.get('noBackup') === '1';
      if (url.searchParams.has('altDown')) state.altDown = url.searchParams.get('altDown') === '1';
      return send(200, 'application/json', JSON.stringify({ noBackup: state.noBackup, altDown: state.altDown }));
    }

    if (url.pathname === '/__state') return send(200, 'application/json', JSON.stringify(state));

    if (url.pathname === '/gql') {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
        if (body.length > 64 * 1024) req.destroy();
      });
      req.on('end', () => {
        state.tokenRequests++;
        let login = 'streamer';
        try {
          const parsed = JSON.parse(body);
          state.playerTypes.push(parsed?.variables?.playerType || 'unknown');
          login = String(parsed?.variables?.login || login);
        } catch {
          state.playerTypes.push('malformed');
        }
        if (state.altDown) return send(503, 'text/plain', 'unavailable');
        // Firma hexadecimal y caducidad legible, como las de Twitch.
        const value = JSON.stringify({ channel: login, expires: Math.floor(Date.now() / 1000) + 600 });
        return send(200, 'application/json', JSON.stringify({ data: { streamPlaybackAccessToken: { value, signature: '0123456789abcdef'.repeat(2) } } }));
      });
      return undefined;
    }

    // Maestra: `usher`. La firma (`sig`, que solo pone la extensión al pedir
    // la alternativa) selecciona la variante limpia. Ruta heredada y v2.
    if (/^\/api\/(?:v\d+\/)?channel\/hls\//.test(url.pathname)) {
      const clean = url.searchParams.has('sig') || url.searchParams.has('token');
      if (clean) {
        state.altMasterRequests++;
        return send(200, 'application/vnd.apple.mpegurl', masterPlaylist(`${origin}/clean`, ''));
      }
      state.masterRequests++;
      // El escenario de la página viaja en las URIs de variante: `ads=always`
      // o un pre-roll de `preroll` segundos desde esta petición.
      let query = '';
      if (url.searchParams.get('ads') === 'always') query = '?ads=always';
      const preroll = Number(url.searchParams.get('preroll'));
      if (Number.isFinite(preroll) && preroll > 0) query = `?pe=${Date.now() + preroll * 1000}&k0=${currentIndex()}`;
      const hevc = url.searchParams.get('hevc') === '1';
      return send(200, 'application/vnd.apple.mpegurl', masterPlaylist(`${origin}/video-weaver`, query, { hevc }));
    }

    const mediaMatch = url.pathname.match(/^\/(video-weaver|clean)\/v1\/playlist\/([\w-]+)\.m3u8$/);
    if (mediaMatch) {
      const clean = mediaMatch[1] === 'clean';
      const quality = mediaMatch[2];
      state.mediaRequests++;
      if (clean) state.backupQualities.push(quality);
      const pe = Number(url.searchParams.get('pe'));
      const k0 = Number(url.searchParams.get('k0'));
      const scenario = {
        always: url.searchParams.get('ads') === 'always',
        prerollEnd: Number.isFinite(pe) && pe > 0 ? pe : 0,
        k0: Number.isInteger(k0) && url.searchParams.has('k0') ? k0 : null,
      };
      return send(200, 'application/vnd.apple.mpegurl', mediaPlaylist({ host: `${origin}/${mediaMatch[1]}`, quality, clean, scenario }));
    }

    // Segmentos: cuerpo irrelevante, solo importa que respondan 200.
    if (url.pathname.endsWith('.ts')) return send(200, 'video/mp2t', Buffer.alloc(64));

    return send(404, 'text/plain', 'not found');
  });

  await new Promise((resolve, reject) => {
    // El manejador de error es solo del arranque: una vez escuchando se
    // retira, para que un error posterior del servidor no se pierda en
    // silencio rechazando una promesa que ya se resolvió.
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  boundPort = server.address().port;

  return {
    url: `http://localhost:${boundPort}/`,
    port: boundPort,
    state,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(resolve);
      }),
  };
}

/**
 * Reproductor falso: crea un Worker desde un blob (igual que Twitch) y ese
 * worker es quien hace `fetch` de la maestra y de las listas, siempre con la
 * URL exacta de la maestra (como el reproductor real). Anota cuánto tarda
 * cada respuesta: una espera larga es un congelamiento.
 */
const WORKER_BODY = `
let mediaUrl = null;

async function resolveMediaUrl() {
  const res = await fetch(ORIGIN + '/api/channel/hls/' + CHANNEL + '.m3u8?allow_source=true' + SCENARIO_PARAM);
  const urls = (await res.text()).split('\\n').filter((l) => l.indexOf('http') === 0);
  // Con \`hevc=1\`, como el reproductor real: si la calidad guardada no está en
  // la maestra, usa la primera. En los demás escenarios, que falte es un fallo.
  return urls.find((l) => l.indexOf('/' + QUALITY + '.m3u8') !== -1) || (SCENARIO_PARAM.indexOf('hevc=1') !== -1 && urls[0]) || null;
}

// Modo "maestra en el hilo principal": el worker NUNCA ve la lista maestra, la
// recibe ya resuelta por postMessage.
if (MASTER_ON_PAGE) {
  self.addEventListener('message', (event) => {
    const data = event.data || {};
    if (typeof data.mockMediaUrl === 'string') mediaUrl = data.mockMediaUrl;
  });
}

let busy = false;
async function tick() {
  if (busy) return;
  busy = true;
  try {
    if (!mediaUrl && !MASTER_ON_PAGE) mediaUrl = await resolveMediaUrl();
    if (!mediaUrl) return;
    const started = Date.now();
    const res = await fetch(mediaUrl);
    const text = await res.text();
    self.postMessage({ kind: 'playlist', text, ms: Date.now() - started });
  } catch (err) {
    self.postMessage({ kind: 'error', message: String(err) });
  } finally {
    busy = false;
  }
}

setInterval(tick, 1000);
tick();
`;

const PLAYER_PAGE = `<!doctype html>
<html lang="es"><head><meta charset="utf-8"><title>Mock Twitch Player</title></head>
<body>
<script>
const PARAMS = new URLSearchParams(location.search);
const QUALITY = PARAMS.get('quality') || 'chunked';
const MASTER_ON_PAGE = PARAMS.get('masterOnPage') === '1';
let SCENARIO_PARAM = PARAMS.get('ads') === 'always' ? '&ads=always' : '';
// \`spy=1\`: la página (no confiable) apunta todo lo que se envía a sus workers
// y hace lo que antes capturaba el injector (una petición «GQL» con Client-ID
// y la maestra por fetch y por XHR desde el hilo principal).
window.__posted = [];
if (PARAMS.get('spy') === '1') {
  const nativePost = Worker.prototype.postMessage;
  Worker.prototype.postMessage = function spyPost(data, ...rest) {
    try { window.__posted.push(JSON.stringify(data)); } catch (e) { window.__posted.push('no-serializable'); }
    return nativePost.call(this, data, ...rest);
  };
  fetch(location.origin + '/__noop?via=gql.twitch.tv', { method: 'POST', headers: { 'Client-ID': 'abcdefghij0123456789' }, body: '{}' }).catch(() => {});
  const xhr = new XMLHttpRequest();
  xhr.open('GET', location.origin + '/api/channel/hls/streamer.m3u8?allow_source=true');
  xhr.send();
}
if (PARAMS.get('preroll')) SCENARIO_PARAM = '&preroll=' + encodeURIComponent(PARAMS.get('preroll'));
// \`hevc=1\`: la maestra de site trae además una calidad 2K en HEVC (con \`quality=1440p60\`, la que se pide).
if (PARAMS.get('hevc') === '1') SCENARIO_PARAM += '&hevc=1';

const source =
  'const ORIGIN=' + JSON.stringify(location.origin) + ';' +
  'const CHANNEL="streamer";' +
  'const QUALITY=' + JSON.stringify(QUALITY) + ';' +
  'const SCENARIO_PARAM=' + JSON.stringify(SCENARIO_PARAM) + ';' +
  'const MASTER_ON_PAGE=' + JSON.stringify(MASTER_ON_PAGE) + ';' +
  ${JSON.stringify(WORKER_BODY)};

// __received es un buffer acotado y __total un contador acumulado: el arnés de
// pruebas no debe crecer sin límite, o su propia memoria contaminaría la
// medición de fugas de la extensión.
window.__received = [];
window.__errors = [];
window.__total = 0;

const makeWorker = () => {
  const w = new Worker(URL.createObjectURL(new Blob([source], { type: 'text/javascript' })));
  w.addEventListener('message', (event) => {
    const data = event.data || {};
    if (data.kind === 'playlist') {
      window.__total++;
      window.__received.push({ at: Date.now(), text: data.text, ms: data.ms });
      if (window.__received.length > 400) window.__received.splice(0, 200);
    } else if (data.kind === 'error') {
      window.__errors.push(data.message);
    }
  });
  return w;
};

if (MASTER_ON_PAGE) {
  // La página resuelve la lista maestra en el hilo principal y SOLO DESPUÉS
  // crea el worker, que nunca ve la maestra.
  fetch(location.origin + '/api/channel/hls/streamer.m3u8?allow_source=true' + SCENARIO_PARAM)
    .then((res) => res.text())
    .then((text) => {
      const worker = makeWorker();
      for (const line of text.split('\\n')) {
        if (line.indexOf('http') === 0 && line.indexOf('/' + QUALITY + '.m3u8') !== -1) {
          worker.postMessage({ mockMediaUrl: line });
          return;
        }
      }
    })
    .catch(() => {});
} else {
  makeWorker();
}
</script>
</body></html>`;

/**
 * Lo que informa cada worker de la página de control: si su `fetch` es el
 * nativo y su origen. Un worker que la extensión no debe tocar responde igual
 * que sin ella.
 */
const WORKER_REPORT_SCRIPT = `self.postMessage({ nativeFetch: Function.prototype.toString.call(self.fetch).indexOf('[native code]') !== -1, origin: String(self.origin) });`;

/**
 * Workers que no son el de IVS: de módulo, `data:`, de otro origen y uno
 * clásico de blob como control (ese sí se instrumenta). Cada resultado va a
 * `window.__workers[nombre]`: `{ok, nativeFetch, origin}` o `{ok:false, error}`.
 */
const WORKERS_PAGE = `<!doctype html>
<html lang="es"><head><meta charset="utf-8"><title>Workers de control</title></head>
<body>
<script>
window.__workers = {};
const REPORT = ${JSON.stringify(WORKER_REPORT_SCRIPT)};
function watch(name, make) {
  let w;
  try {
    w = make();
  } catch (err) {
    window.__workers[name] = { ok: false, error: err && err.name ? err.name : String(err) };
    return;
  }
  w.addEventListener('message', (e) => { window.__workers[name] = Object.assign({ ok: true }, e.data); });
  w.addEventListener('error', (e) => {
    e.preventDefault();
    if (!window.__workers[name]) window.__workers[name] = { ok: false, error: 'error-event' };
  });
}
const blobUrl = (code) => URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
// De módulo: \`import.meta\` solo existe en un módulo. Forzarlo a clásico lo rompería.
watch('module', () => new Worker(blobUrl('void import.meta.url;' + REPORT), { type: 'module' }));
watch('data', () => new Worker('data:text/javascript,' + encodeURIComponent(REPORT)));
// Otro origen (127.0.0.1 frente a localhost): sin la extensión, el constructor lo rechaza.
watch('cross', () => new Worker('http://127.0.0.1:' + location.port + '/worker-script.js'));
watch('classic', () => new Worker(blobUrl(REPORT)));
</script>
</body></html>`;

/**
 * ¿Se está ejecutando este archivo directamente (y no importado)?
 *
 * Comparar con `file://` + `process.argv[1]` no vale en Windows (`file://C:/…`
 * frente a `file:///C:/…`): la conversión la hace `pathToFileURL`. La ruta se
 * resuelve antes con `realpathSync`, igual que hace Node con el módulo
 * principal, para que un enlace simbólico no cambie el resultado.
 *
 * @param {string} metaUrl             `import.meta.url` del módulo.
 * @param {string|undefined} argv1     `process.argv[1]`.
 * @returns {boolean}
 */
export function isDirectRun(metaUrl, argv1) {
  if (!argv1) return false;
  try {
    return metaUrl === pathToFileURL(realpathSync(argv1)).href;
  } catch {
    return false; // la ruta no existe: no es este archivo
  }
}

// Ejecución directa: `npm run mock-server` (o `npm run mock-server -- --port N`)
if (isDirectRun(import.meta.url, process.argv[1])) {
  const at = process.argv.indexOf('--port');
  const port = at === -1 ? MOCK_PORT : Number(process.argv[at + 1]);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error('Uso: node tests/e2e/mock-twitch-server.mjs [--port <0-65535>]');
    process.exit(2);
  }
  const server = await startMockTwitch({ port });
  console.log(`Mock Twitch escuchando en ${server.url}`);
}
