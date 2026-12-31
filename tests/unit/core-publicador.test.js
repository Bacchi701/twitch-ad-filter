/**
 * Incremento 6b: el publicador. Regla de la cabeza,
 * ventana de 15 (30 en una puesta al día), bloque de cola de anuncio quitado
 * entero, reescritura mínima de la lista site (I10) y serialización de una
 * ventana construida (sin EXT-X-START ni DATERANGE, MAP de cada fuente).
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { parseMediaPlaylist } from '../../src/core/m3u8.js';
import { markAdSegments } from '../../src/core/ad-detect.js';
import { keptTailLength, nextHead, renderWindow, rewriteSite, WINDOW_SIZE, MAX_WINDOW } from '../../src/core/publisher.js';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = (name) =>
  readFileSync(join(here, '..', 'fixtures', name), 'utf8')
    .split('\n')
    .filter((l) => !l.startsWith('# '))
    .join('\n');

const entries = (a, b, duration = 2) => Array.from({ length: b - a + 1 }, (_, i) => ({ out: a + i, duration }));

describe('regla de la cabeza', () => {
  test('en frío, cerca del borde: las 15 últimas posiciones', () => {
    expect(nextHead(entries(1000, 1013), { prevHead: null, elapsedS: 0 })).toBe(1000);
    expect(nextHead(entries(1000, 1030), { prevHead: null, elapsedS: 0 })).toBe(1030 - WINDOW_SIZE + 1);
  });

  test('nunca sale más que el tiempo transcurrido más un segmento', () => {
    // 3 posiciones de más, pero solo han pasado 0,07 s: sale una como mucho.
    expect(nextHead(entries(1000, 1017), { prevHead: 1000, elapsedS: 0.07 })).toBe(1001);
    // Con 2,1 s: salen dos.
    expect(nextHead(entries(1000, 1017), { prevHead: 1000, elapsedS: 2.1 })).toBe(1002);
    // Nunca retrocede.
    expect(nextHead(entries(1000, 1010), { prevHead: 1005, elapsedS: 50 })).toBe(1005);
  });

  test('como mucho 30 posiciones durante una puesta al día', () => {
    expect(nextHead(entries(1000, 1050), { prevHead: 1000, elapsedS: 0 })).toBe(1050 - MAX_WINDOW + 1);
  });

  test('nativa: sigue la de site, también acotada por el tiempo, y sin tope de 15', () => {
    expect(nextHead(entries(0, 40), { prevHead: null, elapsedS: 0, native: true, nativeFirst: 0 })).toBe(0);
    expect(nextHead(entries(0, 40), { prevHead: 0, elapsedS: 2.5, native: true, nativeFirst: 5 })).toBe(2);
    expect(nextHead(entries(0, 40), { prevHead: 0, elapsedS: 60, native: true, nativeFirst: 5 })).toBe(5);
    expect(nextHead(entries(0, 40), { prevHead: 0, elapsedS: 60, native: true, nativeFirst: null })).toBe(0);
  });
});

describe('bloque de cola de anuncio: se quita entero', () => {
  test('TS: la PREFETCH de directo se queda; DATERANGE, DISCONTINUITY y PREFETCH de anuncio, fuera', () => {
    const pl = parseMediaPlaylist(fixture('twitch-seq-prefetch-anuncio/site-01.m3u8'));
    const det = markAdSegments(pl);
    const keep = keptTailLength(pl.dangling, det.prefetchAd);
    const kept = pl.dangling.slice(0, keep);
    expect(kept.length).toBeGreaterThan(0);
    expect(kept.every((l) => l.startsWith('#EXT-X-TWITCH-PREFETCH:'))).toBe(true);
    const dropped = pl.dangling.slice(keep);
    expect(dropped.some((l) => l.startsWith('#EXT-X-DATERANGE:'))).toBe(true);
    expect(dropped.some((l) => l === '#EXT-X-DISCONTINUITY')).toBe(true);
    const text = rewriteSite(pl, { mediaSequence: pl.mediaSequence, discontinuitySequence: null, targetDuration: null, keepTail: keep });
    expect(text).not.toMatch(/stitched-ad|twitch-ad-quartile|STREAM-SOURCE="Amazon/);
    expect(text.trimEnd().split('\n').at(-1)).toMatch(/^#EXT-X-TWITCH-PREFETCH:/);
  });

  test('fMP4: también el EXT-X-MAP del anuncio', () => {
    const pl = parseMediaPlaylist(fixture('twitch-media-midroll-announce-prefetch-fmp4.m3u8'));
    const det = markAdSegments(pl);
    const keep = keptTailLength(pl.dangling, det.prefetchAd);
    const text = rewriteSite(pl, { mediaSequence: pl.mediaSequence, discontinuitySequence: null, targetDuration: null, keepTail: keep });
    const tail = text.trimEnd().split('\n');
    const lastUri = tail.findLastIndex((l) => l !== '' && !l.startsWith('#'));
    expect(tail.slice(lastUri + 1).every((l) => l.startsWith('#EXT-X-TWITCH-PREFETCH:'))).toBe(true);
    expect(pl.dangling.slice(keep).some((l) => l.startsWith('#EXT-X-MAP:'))).toBe(true);
  });

  test('una cola limpia se queda entera; cualquier etiqueta rara corta', () => {
    expect(keptTailLength(['#EXT-X-TWITCH-PREFETCH:a', '#EXT-X-TWITCH-PREFETCH:b'])).toBe(2);
    expect(keptTailLength(['#EXT-X-TWITCH-PREFETCH:a', '#EXT-X-TWITCH-LIVE-SEQUENCE:9', '#EXT-X-TWITCH-PREFETCH:b'])).toBe(3);
    expect(keptTailLength(['#EXT-X-TWITCH-PREFETCH:a', '#EXT-X-TWITCH-PREFETCH:b'], [false, true])).toBe(1);
    expect(keptTailLength(['#EXT-X-TWITCH-PREFETCH:a', '#EXT-X-RARA'])).toBe(1);
  });
});

describe('reescritura mínima de la lista site (I10)', () => {
  const clean = fixture('twitch-media-clean-live-ll-prefetch-fmp4.m3u8');

  test('sin cambios es la lista original byte a byte, con sus PREFETCH', () => {
    const pl = parseMediaPlaylist(clean);
    const text = rewriteSite(pl, { mediaSequence: pl.mediaSequence, discontinuitySequence: null, targetDuration: null, keepTail: pl.dangling.length });
    expect(text).toBe(clean);
  });

  test('solo MEDIA-SEQUENCE, DS y TARGETDURATION', () => {
    const pl = parseMediaPlaylist(clean);
    const text = rewriteSite(pl, { mediaSequence: pl.mediaSequence + 7, discontinuitySequence: 2, targetDuration: 9, keepTail: pl.dangling.length });
    const headers = ['#EXT-X-MEDIA-SEQUENCE:', '#EXT-X-DISCONTINUITY-SEQUENCE:', '#EXT-X-TARGETDURATION:'];
    const rest = (t) => t.split('\n').filter((l) => !headers.some((h) => l.startsWith(h)));
    expect(rest(text)).toEqual(rest(clean));
    expect(text.split('\n').filter((l) => headers.some((h) => l.startsWith(h)))).toEqual([
      '#EXT-X-TARGETDURATION:9',
      `#EXT-X-MEDIA-SEQUENCE:${pl.mediaSequence + 7}`,
      '#EXT-X-DISCONTINUITY-SEQUENCE:2',
    ]);
    // Sin MEDIA-SEQUENCE de origen, se añade tras #EXTM3U.
    const bare = parseMediaPlaylist(clean.replace(/#EXT-X-MEDIA-SEQUENCE:\d+\n/, ''));
    const added = rewriteSite(bare, { mediaSequence: 42, discontinuitySequence: null, targetDuration: null, keepTail: 0 }).split('\n');
    expect(added.slice(0, 2)).toEqual(['#EXTM3U', '#EXT-X-MEDIA-SEQUENCE:42']);
    // Una DS de origen no se duplica.
    const withDs = parseMediaPlaylist(clean.replace('#EXT-X-MEDIA-SEQUENCE:', '#EXT-X-DISCONTINUITY-SEQUENCE:5\n#EXT-X-MEDIA-SEQUENCE:'));
    const once = rewriteSite(withDs, { mediaSequence: 1, discontinuitySequence: 3, targetDuration: null, keepTail: 0 });
    expect(once.split('\n').filter((l) => l.startsWith('#EXT-X-DISCONTINUITY-SEQUENCE:'))).toEqual(['#EXT-X-DISCONTINUITY-SEQUENCE:3']);
  });
});

describe('ventana construida', () => {
  const site = parseMediaPlaylist(fixture('twitch-media-preroll-stitched-fmp4.m3u8'));
  const alt = parseMediaPlaylist(fixture('twitch-media-clean-live-fmp4.m3u8'));
  const altMap = alt.segments[0].tags.find((t) => t.startsWith('#EXT-X-MAP:'));
  const fromAlt = alt.segments.slice(0, 3).map((seg, i) => ({
    out: 1800 + i,
    g: 1800 + i,
    local: null,
    source: 'alt',
    ad: false,
    uri: seg.uri,
    tags: seg.tags,
    duration: seg.duration,
    map: altMap,
    disc: false,
  }));

  test('sin EXT-X-START ni DATERANGE; MAP de la fuente en su primer segmento; LIVE-SEQUENCE del primero', () => {
    const text = renderWindow({ header: site.header, entries: fromAlt, prefetch: [], targetDuration: 6, discontinuitySequence: null, failopen: false });
    expect(site.header.some((l) => l.startsWith('#EXT-X-START:'))).toBe(true);
    expect(text).not.toContain('#EXT-X-START');
    expect(text).not.toContain('#EXT-X-DATERANGE');
    expect(text).not.toContain('#EXT-X-DISCONTINUITY-SEQUENCE');
    expect(text.split('\n').filter((l) => l.startsWith('#EXT-X-MAP:'))).toEqual([altMap]);
    expect(text).toContain('#EXT-X-MEDIA-SEQUENCE:1800\n');
    expect(text).toContain('#EXT-X-TWITCH-LIVE-SEQUENCE:1800\n');
    expect(text).toContain('#EXT-X-TARGETDURATION:6\n');
    expect(text.split('\n').filter((l) => l.startsWith('#EXTINF:')).every((l) => l.endsWith(',live'))).toBe(true);
  });

  test('cambio de fuente: DISCONTINUITY y el MAP de la nueva; DS cuando ya hay una publicada', () => {
    const siteMap = '#EXT-X-MAP:URI="https://example.invalid/site-init.mp4"';
    const mixed = [...fromAlt, { ...fromAlt[2], out: 1803, g: 1803, source: 'site', uri: 'https://example.invalid/s.mp4', map: siteMap, disc: true }];
    const text = renderWindow({ header: site.header, entries: mixed, prefetch: ['#EXT-X-TWITCH-PREFETCH:https://example.invalid/p.mp4'], targetDuration: 6, discontinuitySequence: 4, failopen: false });
    const lines = text.split('\n');
    const disc = lines.indexOf('#EXT-X-DISCONTINUITY');
    expect(lines[disc + 1]).toBe(siteMap);
    expect(lines).toContain('#EXT-X-DISCONTINUITY-SEQUENCE:4');
    expect(lines.at(-2)).toBe('#EXT-X-TWITCH-PREFETCH:https://example.invalid/p.mp4');
  });

  test('en fail-open se conservan los DATERANGE de site', () => {
    const ad = site.segments.slice(0, 2).map((seg, i) => ({ out: i, g: null, local: i, source: 'site', ad: true, uri: seg.uri, tags: seg.tags, duration: seg.duration, map: null, disc: false }));
    expect(renderWindow({ header: site.header, entries: ad, prefetch: [], targetDuration: 5, discontinuitySequence: null, failopen: true })).toContain('twitch-stitched-ad');
    expect(renderWindow({ header: site.header, entries: ad, prefetch: [], targetDuration: 5, discontinuitySequence: null, failopen: false })).not.toContain('#EXT-X-DATERANGE');
  });
});
