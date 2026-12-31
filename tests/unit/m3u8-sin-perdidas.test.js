/**
 * Incremento 1 de la Fase 4: parser sin pérdidas,
 * PREFETCH y bloque de cola de anuncio.
 *
 *  - El modelo por líneas reproduce byte a byte cualquier lista real.
 *  - Las `#EXT-X-TWITCH-PREFETCH` se conservan solo en listas sin ningún
 *    marcador de anuncio y sin sustitución; sin ellas, Twitch desactiva la baja
 *    latencia (H-07; de ~2 s a 11-13 s medidos en la Fase 1b).
 *  - El bloque de cola de anuncio (DATERANGE stitched-ad, stream-source,
 *    cuartil, DISCONTINUITY, MAP y PREFETCH del anuncio) nunca sale por partes.
 *  - En una lista limpia, las `DISCONTINUITY` propias de Twitch se conservan y
 *    no se inventa una `DISCONTINUITY-SEQUENCE` que Twitch no envía (H-06).
 */

import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MAX_PLAYLIST_CHARS,
  MAX_PLAYLIST_LINES,
  parseMediaPlaylist,
  serializeOriginal,
} from '../../src/core/m3u8.js';
import { hasAdMarkers, markAdSegments } from '../../src/core/ad-detect.js';
import { createSpliceState, passthrough } from '../../src/core/splicer.js';
import { makeMediaPlaylist } from '../fixtures/playlists.js';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures');

/** @param {string} dir @returns {string[]} */
function m3u8Files(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...m3u8Files(full));
    else if (entry.name.endsWith('.m3u8')) out.push(full);
  }
  return out.sort();
}

/** @param {string} name */
const fixture = (name) => readFileSync(join(FIXTURES, name), 'utf8');

/** @param {string} text */
function prepare(text) {
  const playlist = parseMediaPlaylist(text);
  markAdSegments(playlist);
  return playlist;
}

/** @param {string} text */
const prefetchLines = (text) => text.split('\n').filter((l) => l.startsWith('#EXT-X-TWITCH-PREFETCH:'));

const ALL = m3u8Files(FIXTURES);

describe('modelo por líneas sin pérdidas', () => {
  test('hay fixtures reales que recorrer', () => {
    expect(ALL.length).toBeGreaterThan(200);
  });

  test.each(ALL.map((f) => [relative(FIXTURES, f)]))('%s sale byte a byte', (name) => {
    const text = fixture(name);
    expect(serializeOriginal(parseMediaPlaylist(text))).toBe(text);
  });

  test('conserva CRLF, líneas vacías y la falta de salto final', () => {
    const base = makeMediaPlaylist({ count: 3 });
    for (const text of [base.replace(/\n/g, '\r\n'), `${base}\n\n`, base.trimEnd(), `\r\n${base}`]) {
      expect(serializeOriginal(parseMediaPlaylist(text))).toBe(text);
    }
  });

  test('una lista por encima del tope de tamaño se rechaza', () => {
    const big = `#EXTM3U\n${'#'.repeat(MAX_PLAYLIST_CHARS)}\n`;
    expect(() => parseMediaPlaylist(big)).toThrow(RangeError);
  });

  test('una lista por encima del tope de líneas se rechaza', () => {
    const many = `#EXTM3U\n${'#X\n'.repeat(MAX_PLAYLIST_LINES)}`;
    expect(() => parseMediaPlaylist(many)).toThrow(RangeError);
  });

  test('los topes son los del plan (512 KB y 5000 líneas)', () => {
    expect(MAX_PLAYLIST_CHARS).toBe(512 * 1024);
    expect(MAX_PLAYLIST_LINES).toBe(5000);
  });

  test('separa las PREFETCH del resto de la cola', () => {
    const playlist = parseMediaPlaylist(fixture('twitch-media-clean-live-ll-prefetch-fmp4.m3u8'));
    expect(playlist.prefetch).toHaveLength(2);
    expect(playlist.prefetch.every((l) => l.startsWith('#EXT-X-TWITCH-PREFETCH:'))).toBe(true);
  });
});

describe('marcadores de anuncio en cualquier línea de la lista', () => {
  test.each([
    'twitch-media-clean-live-ll-prefetch-fmp4.m3u8',
    'twitch-media-clean-live-ts.m3u8',
    'twitch-media-clean-live-fmp4.m3u8',
    'twitch-media-embed-clean-during-preroll-ts.m3u8',
    'twitch-seq-prefetch-anuncio/site-00.m3u8',
    'twitch-seq-prefetch-anuncio/embed-00.m3u8',
  ])('%s no tiene marcadores', (name) => {
    expect(hasAdMarkers(parseMediaPlaylist(fixture(name)))).toBe(false);
  });

  test.each([
    // El anuncio solo se ve en la cola (anunciado): ningún #EXTINF de anuncio.
    'twitch-media-midroll-announce-prefetch-fmp4.m3u8',
    'twitch-seq-prefetch-anuncio/site-01.m3u8',
    'twitch-seq-prefetch-anuncio/site-02.m3u8',
    'twitch-media-preroll-stitched-ts.m3u8',
    'twitch-media-preroll-stitched-fmp4.m3u8',
    'twitch-media-midroll-pod2-ad-to-live-ts.m3u8',
  ])('%s tiene marcadores', (name) => {
    expect(hasAdMarkers(parseMediaPlaylist(fixture(name)))).toBe(true);
  });

  test('un título de #EXTINF distinto de live es un marcador', () => {
    const text = makeMediaPlaylist({ count: 3 }).replace(/(#EXTINF:[0-9.]+),live/, '$1,Amazon|1');
    expect(hasAdMarkers(parseMediaPlaylist(text))).toBe(true);
  });

  test('un stream-source distinto de live en la cola es un marcador', () => {
    const text = `${makeMediaPlaylist({ count: 3 })}#EXT-X-DATERANGE:ID="s",CLASS="twitch-stream-source",START-DATE="2026-08-17T12:00:30.000Z",X-TV-TWITCH-STREAM-SOURCE="Amazon|1"\n`;
    expect(hasAdMarkers(parseMediaPlaylist(text))).toBe(true);
  });
});

describe('passthrough: PREFETCH y bloque de cola', () => {
  test('una lista limpia de baja latencia conserva sus 2 PREFETCH tras el último segmento', () => {
    const text = passthrough(prepare(fixture('twitch-media-clean-live-ll-prefetch-fmp4.m3u8')), createSpliceState()).text;
    const lines = text.trimEnd().split('\n');
    expect(prefetchLines(text)).toHaveLength(2);
    expect(lines.slice(-2).every((l) => l.startsWith('#EXT-X-TWITCH-PREFETCH:'))).toBe(true);
  });

  test('las PREFETCH de una lista limpia siguen saliendo en los refrescos', () => {
    const state = createSpliceState();
    passthrough(prepare(fixture('twitch-seq-prefetch-anuncio/site-00.m3u8')), state);
    const again = passthrough(prepare(fixture('twitch-seq-prefetch-anuncio/site-00.m3u8')), state).text;
    expect(prefetchLines(again)).toHaveLength(2);
  });

  test.each([
    'twitch-media-midroll-announce-prefetch-fmp4.m3u8',
    'twitch-seq-prefetch-anuncio/site-01.m3u8',
  ])('%s: con el anuncio anunciado no sale nada del bloque de cola', (name) => {
    const playlist = prepare(fixture(name));
    expect(playlist.segments.some((s) => s.ad)).toBe(false); // llega por passthrough
    // Los fixtures llevan comentarios de documentación (`# Caso: ...`) que
    // nombran el bloque; solo cuentan las líneas HLS.
    const text = passthrough(playlist, createSpliceState())
      .text.split('\n')
      .filter((l) => !l.startsWith('# '))
      .join('\n');
    expect(text).not.toMatch(/twitch-stitched-ad|stitched-ad-|twitch-ad-quartile|X-TV-TWITCH-AD-/);
    expect(text).not.toMatch(/X-TV-TWITCH-STREAM-SOURCE="(?!live)/);
    expect(prefetchLines(text)).toHaveLength(0);
    expect(text).not.toContain('REDACTED-init1');
    const last = text.trimEnd().split('\n').pop();
    expect(last.startsWith('#')).toBe(false); // termina en un segmento, nada colgando
  });

  test('un DATERANGE twitch-maf-ad en la cola cuenta como marca y no sale', () => {
    const tail =
      '#EXT-X-DATERANGE:ID="maf-1",CLASS="twitch-maf-ad",START-DATE="2026-08-17T12:00:30.000Z",DURATION=30.0\n' +
      '#EXT-X-TWITCH-PREFETCH:https://video-weaver.ams1.hls.ttvnw.net/v1/segment/p0.ts\n';
    const playlist = prepare(`${makeMediaPlaylist({ count: 4 })}${tail}`);
    expect(hasAdMarkers(playlist)).toBe(true);
    const text = passthrough(playlist, createSpliceState()).text;
    expect(text).not.toContain('twitch-maf-ad');
    expect(prefetchLines(text)).toHaveLength(0);
  });

  test('una cola con algo más que PREFETCH no se publica', () => {
    const tail =
      '#EXT-X-DISCONTINUITY\n#EXT-X-PROGRAM-DATE-TIME:2026-08-17T12:00:30.000Z\n' +
      '#EXT-X-TWITCH-PREFETCH:https://video-weaver.ams1.hls.ttvnw.net/v1/segment/p0.ts\n';
    const text = passthrough(prepare(`${makeMediaPlaylist({ count: 4 })}${tail}`), createSpliceState()).text;
    const last = text.trimEnd().split('\n').pop();
    expect(last.startsWith('#')).toBe(false);
    expect(prefetchLines(text)).toHaveLength(0);
  });

  test('al volver de la alternativa no se duplica una DISCONTINUITY que ya traía el segmento', () => {
    const state = createSpliceState();
    state.source = 'backup'; // la última respuesta salió de la alternativa
    const base = makeMediaPlaylist({ count: 4 });
    const first = base.split('\n').find((l) => l && !l.startsWith('#'));
    const out = passthrough(prepare(base.replace(first, `#EXT-X-DISCONTINUITY\n${first}`)), state).text;
    expect((out.match(/^#EXT-X-DISCONTINUITY$/gm) || []).length).toBe(1);
  });

  test('una lista de exactamente el tope de líneas, con salto final, se acepta', () => {
    const lines = ['#EXTM3U', ...Array.from({ length: MAX_PLAYLIST_LINES - 1 }, () => '#X')];
    expect(() => parseMediaPlaylist(`${lines.join('\n')}\n`)).not.toThrow();
  });

  test('una lista limpia no lleva DISCONTINUITY-SEQUENCE si no hay discontinuidades propias', () => {
    const text = passthrough(prepare(fixture('twitch-media-clean-live-ts.m3u8')), createSpliceState()).text;
    expect(text).not.toContain('#EXT-X-DISCONTINUITY-SEQUENCE');
  });

  test('una DISCONTINUITY propia de Twitch en una lista limpia se conserva', () => {
    const base = makeMediaPlaylist({ count: 5 });
    const uris = base.split('\n').filter((l) => l && !l.startsWith('#'));
    const text = base.replace(uris[2], `#EXT-X-DISCONTINUITY\n${uris[2]}`);
    const out = passthrough(prepare(text), createSpliceState()).text;
    expect((out.match(/^#EXT-X-DISCONTINUITY$/gm) || []).length).toBe(1);
    const reparsed = parseMediaPlaylist(out);
    expect(reparsed.segments[2].discontinuity).toBe(true);
  });

  test('los DATERANGE no publicitarios de una lista limpia se conservan', () => {
    const original = fixture('twitch-media-clean-live-ll-prefetch-fmp4.m3u8');
    const text = passthrough(prepare(original), createSpliceState()).text;
    const ranges = (s) => s.split('\n').filter((l) => l.startsWith('#EXT-X-DATERANGE:'));
    expect(ranges(text)).toEqual(ranges(original));
  });
});
