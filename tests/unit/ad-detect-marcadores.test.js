/**
 * Incremento 2 de la Fase 4: detector por marcador.
 *
 *  - Manda el título de #EXTINF: si existe y no es `live`, es anuncio. Como
 *    respaldo, el DATERANGE de anuncio de clase exacta (`twitch-stitched-ad`,
 *    `twitch-maf-ad`, ID `stitched-ad-*` o `X-TV-TWITCH-AD-ROLL-TYPE`), con el
 *    punto medio del segmento dentro del intervalo, CUE-OUT/CUE-IN y las pistas
 *    de URI.
 *  - No son anuncio por sí solos `twitch-trigger`, `twitch-session`,
 *    `twitch-stream-source`, `twitch-ad-quartile` ni `twitch-assignment`.
 *  - Las PREFETCH se clasifican por su posición en la cola.
 *  - Un anuncio anunciado (DATERANGE de anuncio por delante y todos los títulos
 *    `live`) se marca por delante.
 *
 * La verdad de terreno son las etiquetas de `tests/fixtures/etiquetas/`, hechas
 * aparte y sin el detector del proyecto; las dudosas se leen con su propuesta.
 */

import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseMediaPlaylist } from '../../src/core/m3u8.js';
import { markAdSegments, isStitchedAdDateRange } from '../../src/core/ad-detect.js';
import { createSpliceState, passthrough, stripAds } from '../../src/core/splicer.js';
import { makeMediaPlaylist } from '../fixtures/playlists.js';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures');
const LABELS = join(FIXTURES, 'etiquetas');

/** @returns {Array<[string, boolean[]]>} [ruta del fixture, anuncio por entrada] */
function labelledLists() {
  const out = [];
  for (const file of readdirSync(LABELS).filter((f) => f.endsWith('.json') && f !== 'indice.json').sort()) {
    const doc = JSON.parse(readFileSync(join(LABELS, file), 'utf8'));
    for (const [name, list] of Object.entries(doc.listas)) {
      if (list.tipo !== 'medios') continue;
      const ad = list.entradas.map((e) => (e.etiqueta === 'dudosa' ? e.propuesta : e.etiqueta) === 'anuncio');
      out.push([join(doc.carpeta, name), ad]);
    }
  }
  return out;
}

/** @param {string} name */
const fixture = (name) => readFileSync(join(FIXTURES, name), 'utf8');

/** @param {string} text */
function detect(text) {
  const playlist = parseMediaPlaylist(text);
  const result = markAdSegments(playlist);
  return { playlist, result, entries: [...playlist.segments.map((s) => s.ad), ...result.prefetchAd] };
}

const LISTS = labelledLists();

describe('contra las etiquetas de verdad', () => {
  test('están todas las listas de medios etiquetadas', () => {
    expect(LISTS).toHaveLength(125);
    expect(LISTS.reduce((n, [, ad]) => n + ad.length, 0)).toBeGreaterThan(2100);
  });

  test.each(LISTS)('%s: 0 falsos positivos y 0 falsos negativos', (name, expected) => {
    expect(detect(fixture(name)).entries).toEqual(expected);
  });
});

describe('tabla por marcador', () => {
  const base = () => makeMediaPlaylist({ count: 4 });
  /** @param {string} text */
  const uris = (text) => text.split('\n').filter((l) => l && !l.startsWith('#'));
  /** Antepone `tags` al segmento `i` de la lista. */
  const before = (text, i, tags) => text.replace(uris(text)[i], `${tags}\n${uris(text)[i]}`);
  const START = '2026-08-17T12:00:02.000Z'; // PDT del segmento 1
  const range = (attrs) => `#EXT-X-DATERANGE:${attrs},START-DATE="${START}",DURATION=2.000`;

  test('título distinto de live → anuncio', () => {
    const text = base().replace(/(#EXTINF:2\.000),live\n(\S+_1\.ts)/, '$1,Amazon|1\n$2');
    expect(detect(text).playlist.segments.map((s) => s.ad)).toEqual([false, true, false, false]);
  });

  test.each(['LIVE', 'Live', 'live|1', 'live​', 'desconocido'])(
    'un título desconocido (%j) no es anuncio por sí solo',
    (title) => {
      const text = base().replace(/(#EXTINF:2\.000),live\n(\S+_1\.ts)/, `$1,${title}\n$2`);
      expect(detect(text).playlist.segments.some((s) => s.ad)).toBe(false);
    },
  );

  test('con títulos desconocidos y sin alternativa, el stream sigue avanzando (fallo abierto)', () => {
    const state = createSpliceState();
    let text = '';
    for (let start = 0; start <= 24; start += 2) {
      let list = makeMediaPlaylist({ count: 6, startIndex: start });
      if (start >= 6) list = list.replace(/#EXTINF:2\.000,live/g, '#EXTINF:2.000,LIVE');
      const playlist = parseMediaPlaylist(list);
      markAdSegments(playlist);
      text = playlist.segments.some((s) => s.ad) ? stripAds(playlist, state).text : passthrough(playlist, state).text;
    }
    expect(text).toContain('chunked_29.ts');
  });

  test.each([
    ['CLASS="twitch-stitched-ad",ID="x"', true],
    ['ID="stitched-ad-1-2000"', true],
    ['CLASS="twitch-maf-ad",ID="maf-1"', true], // H-18
    ['ID="r",X-TV-TWITCH-AD-ROLL-TYPE="MIDROLL"', true],
    ['CLASS="twitch-ad-quartile",ID="quartile-1-0",X-TV-TWITCH-AD-QUARTILE="0"', false], // HIP-3
    ['CLASS="twitch-trigger",ID="trigger-1"', false],
    ['CLASS="twitch-session",ID="playlist-session-1"', false],
    ['CLASS="twitch-stream-source",ID="source-1",X-TV-TWITCH-STREAM-SOURCE="live"', false],
    ['CLASS="twitch-assignment",ID="assignment-1"', false],
  ])('DATERANGE %s sobre el segmento 1 → anuncio: %s', (attrs, isAd) => {
    const { playlist } = detect(before(base(), 1, range(attrs)));
    expect(playlist.segments[1].ad).toBe(isAd);
    expect(playlist.segments.filter((s) => s.ad)).toHaveLength(isAd ? 1 : 0);
  });

  test('isStitchedAdDateRange no acepta el prefijo X-TV-TWITCH-AD- por sí solo', () => {
    expect(isStitchedAdDateRange({ 'X-TV-TWITCH-AD-QUARTILE': '0' })).toBe(false);
    expect(isStitchedAdDateRange({ CLASS: 'twitch-ad-quartile' })).toBe(false);
    expect(isStitchedAdDateRange({ CLASS: 'twitch-maf-ad' })).toBe(true);
  });

  test('un intervalo que solo roza el inicio de un segmento no lo marca (punto medio)', () => {
    // Termina 1 ms después de que empiece el segmento 2.
    const text = before(base(), 0, '#EXT-X-DATERANGE:ID="stitched-ad-1",CLASS="twitch-stitched-ad",START-DATE="2026-08-17T12:00:00.000Z",DURATION=4.001');
    expect(detect(text).playlist.segments.map((s) => s.ad)).toEqual([true, true, false, false]);
  });
});

describe('bordes de la revisión', () => {
  /** @param {Array<[number, string, string?]>} segs [duración, título, etiquetas previas] */
  function build(segs, { pdt = true, tail = '' } = {}) {
    const lines = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:2', '#EXT-X-MEDIA-SEQUENCE:0'];
    let t = Date.parse('2026-08-17T12:00:00.000Z');
    if (!pdt) lines.push(`#EXT-X-PROGRAM-DATE-TIME:${new Date(t).toISOString()}`);
    segs.forEach(([d, title, before], i) => {
      if (before) lines.push(before.replace('@', new Date(t).toISOString()));
      if (pdt) lines.push(`#EXT-X-PROGRAM-DATE-TIME:${new Date(t).toISOString()}`);
      lines.push(`#EXTINF:${d.toFixed(3)},${title}`, `seg_${i}.ts`);
      t += d * 1000;
    });
    return `${lines.join('\n')}\n${tail.replace('@', new Date(t).toISOString())}`;
  }
  const AD = '#EXT-X-DATERANGE:ID="stitched-ad-1",CLASS="twitch-stitched-ad",START-DATE="@",DURATION=4.000';
  const ads = (text) => parseMediaPlaylist(text).segments.length && detect(text).playlist.segments.map((s) => (s.ad ? 'A' : 'C')).join('');

  test('un segmento corto de directo justo antes del inicio del anuncio no es anuncio', () => {
    expect(ads(build([[2, 'live'], [2, 'live'], [0.8, 'live'], [2, 'Amazon|1', AD], [2, 'Amazon|1']]))).toBe('CCCAA');
  });

  test('con el anuncio anunciado tras un segmento corto, la lista está anunciada y sin anuncio', () => {
    const { result } = detect(build([[2, 'live'], [2, 'live'], [0.8, 'live']], { tail: `${AD}\n#EXT-X-DISCONTINUITY\n#EXT-X-TWITCH-PREFETCH:p0.ts\n` }));
    expect(result.hasAd).toBe(false);
    expect(result.announced).toBe(true);
  });

  test('sin PDT por segmento, el tramo por duración se gasta durante el anuncio, no después', () => {
    const AD6 = '#EXT-X-DATERANGE:ID="stitched-ad-1",CLASS="twitch-stitched-ad",START-DATE="@",DURATION=6.000';
    const text = build([[2, 'live'], [2, 'Amazon|1', AD6], [2, 'Amazon|1'], [2, 'Amazon|1'], [2, 'live'], [2, 'live'], [2, 'live'], [2, 'live']], { pdt: false });
    expect(ads(text)).toBe('CAAACCCC');
  });
});

describe('casos del plan', () => {
  test('twitch-media-preroll-to-live-ts.m3u8 da 8 segmentos de anuncio, no 9 (borde de 1 ms)', () => {
    const { result } = detect(fixture('twitch-media-preroll-to-live-ts.m3u8'));
    expect(result.adSegments).toBe(8);
  });

  test.each([
    'twitch-media-midroll-announce-prefetch-fmp4.m3u8',
    'twitch-seq-prefetch-anuncio/site-01.m3u8',
  ])('%s: el anuncio anunciado se marca por delante', (name) => {
    const { result } = detect(fixture(name));
    expect(result.hasAd).toBe(false);
    expect(result.announced).toBe(true);
  });

  test('una lista limpia no está anunciada', () => {
    expect(detect(fixture('twitch-media-clean-live-ll-prefetch-fmp4.m3u8')).result.announced).toBe(false);
  });

  test('PREFETCH tras stitched-ad + DISCONTINUITY es de anuncio; la de antes, de directo', () => {
    const { result } = detect(fixture('twitch-media-midroll-announce-prefetch-fmp4.m3u8'));
    expect(result.prefetchAd).toEqual([false, true, true]);
  });

  test('PREFETCH tras una cola de directo sin marcadores es de directo', () => {
    expect(detect(fixture('twitch-media-preroll-to-live-ts.m3u8')).result.prefetchAd).toEqual([false, false]);
  });
});
