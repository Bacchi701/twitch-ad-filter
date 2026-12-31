/**
 * Fail-open coherente: sin alternativa, el
 * anuncio sale entero y con numeración consecutiva, también cuando una lista
 * de site llega con dos posiciones de avance (una respuesta retenida casi 1 s
 * hace que el reproductor se salte una lista) y trae a la vez el final del
 * anuncio y el regreso del directo.
 *
 * Visto en el e2e con el simulador (pre-roll con la alternativa caída): la
 * sesión pasaba de FAILOPEN a RECOVER con esa misma lista y se saltaba el
 * último segmento de anuncio, que nunca se había publicado (ad_5 → live_7, sin
 * ad_6), declarando un hueco con una época nueva que ninguna fuente justificaba.
 */

import { createCore } from '../../src/core/core.js';
import { parseMediaPlaylist } from '../../src/core/m3u8.js';
import { STATE } from '../../src/core/session.js';

const T0 = Date.UTC(2026, 10, 1, 12, 0, 0);
const pdt = (k) => new Date(T0 + k * 1000).toISOString();
const MASTER_URL = 'https://usher.ttvnw.net/api/channel/hls/canal.m3u8';
const LIST = 'https://pop.playlist.ttvnw.net/v1/playlist/chunked.m3u8';
const MASTER = `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=6000000,CODECS="avc1.64002A,mp4a.40.2",RESOLUTION=1920x1080,FRAME-RATE=60.000,STABLE-VARIANT-ID="chunked"\n${LIST}\n`;
/** Primer segmento de directo: el pre-roll ocupa k = 0..6. */
const LIVE_FROM = 7;

/** Lista de site como la de Twitch (y la del simulador): ventana de 6 desde `idx`. */
function site(idx) {
  const isAd = (k) => k < LIVE_FROM;
  const lines = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:2', `#EXT-X-MEDIA-SEQUENCE:${idx}`];
  if (!isAd(idx)) lines.push(`#EXT-X-TWITCH-LIVE-SEQUENCE:${idx}`);
  for (let i = 0; i < 6; i++) {
    const k = idx + i;
    const ad = isAd(k);
    const prevAd = i > 0 && isAd(k - 1);
    if (ad && (i === 0 || !prevAd)) {
      lines.push(
        '#EXT-X-DISCONTINUITY',
        `#EXT-X-DATERANGE:ID="stitched-ad-0",CLASS="twitch-stitched-ad",START-DATE="${pdt(0)}",DURATION=${LIVE_FROM}.000,X-TV-TWITCH-AD-POD-LENGTH="1",X-TV-TWITCH-AD-ROLL-TYPE="PREROLL"`,
      );
    } else if (!ad && prevAd) {
      lines.push('#EXT-X-DISCONTINUITY', `#EXT-X-TWITCH-LIVE-SEQUENCE:${k}`);
    }
    lines.push(`#EXT-X-PROGRAM-DATE-TIME:${pdt(k)}`, `#EXTINF:1.000,${ad ? 'Amazon|1' : 'live'}`, `https://x.ttvnw.net/v1/segment/${ad ? 'ad' : 'live'}_${k}.ts`);
  }
  return `${lines.join('\n')}\n`;
}

/** Recorre la secuencia de listas y devuelve lo publicado con su `out`. */
async function run(sequence) {
  let t = 0;
  const core = createCore({ now: () => t, setTimeout: () => 0, clearTimeout: () => {}, alternative: { latest: () => null, next: async () => null } });
  core.onMaster(MASTER_URL, MASTER);
  const outs = [];
  const states = [];
  for (const idx of sequence) {
    t = idx * 1000 + 500;
    const { text } = await core.processMedia(LIST, site(idx));
    const pl = parseMediaPlaylist(text);
    outs.push(pl.segments.map((s, i) => ({ out: pl.mediaSequence + i, name: s.uri.split('/').pop().replace('.ts', '') })));
    states.push(core.sessionOf(LIST).state);
  }
  return { outs, states, stats: core.stats() };
}

/** Todo lo publicado, por `out` (comprueba de paso que un out nunca cambia de contenido). */
function published(outs) {
  const byOut = new Map();
  for (const list of outs) {
    for (const { out, name } of list) {
      if (byOut.has(out)) expect(byOut.get(out)).toBe(name);
      byOut.set(out, name);
    }
  }
  return [...byOut.entries()].sort((a, b) => a[0] - b[0]);
}

describe('fail-open con una lista de site que avanza dos posiciones', () => {
  test('control: sin saltos, el anuncio sale entero y el directo sigue', async () => {
    const { outs } = await run([0, 1, 2, 3, 4]);
    const names = published(outs).map(([, n]) => n);
    expect(names.slice(0, 9)).toEqual(['ad_0', 'ad_1', 'ad_2', 'ad_3', 'ad_4', 'ad_5', 'ad_6', 'live_7', 'live_8']);
  });

  test('con un salto, el último segmento de anuncio no se pierde y la numeración sigue seguida', async () => {
    const { outs, states, stats } = await run([0, 2, 3, 4, 5]);
    const all = published(outs);
    const names = all.map(([, n]) => n);
    expect(names.slice(0, 9)).toEqual(['ad_0', 'ad_1', 'ad_2', 'ad_3', 'ad_4', 'ad_5', 'ad_6', 'live_7', 'live_8']);
    // out consecutivos: ningún hueco, ni declarado ni sin declarar.
    all.forEach(([out], i) => expect(out).toBe(all[0][0] + i));
    expect(stats.gapEpoch || 0).toBe(0);
    // La lista que trae el resto del anuncio sigue en fail-open; la siguiente ya recupera.
    expect(states[1]).toBe(STATE.FAILOPEN);
    expect(states.slice(2)).toContain(STATE.RECOVER);
  });

  test('con un salto que deja el anuncio entero fuera de la ventana, el directo sigue sin hueco inventado', async () => {
    // De la lista 0 (ad_0..ad_5) a la 7 (live_7..live_12): ad_6 ya no está en
    // ninguna lista; el hueco es real y se declara.
    const { outs } = await run([0, 7, 8]);
    const names = published(outs).map(([, n]) => n);
    expect(names).toContain('live_7');
    expect(names).not.toContain('ad_6');
  });
});
