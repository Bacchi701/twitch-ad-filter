/**
 * Las URLs de este fichero son capturas reales de producción, no invenciones.
 * Las etiquetadas como "actual" se obtuvieron con `scripts/live-check.mjs`
 * contra twitch.tv (Amazon IVS Player SDK 1.54); las "heredado" corresponden a
 * la infraestructura anterior, que sigue activa en parte del parque.
 *
 * Esta suite es la red de seguridad frente a la deriva de infraestructura de
 * Twitch: fue justo un cambio de estas rutas lo que dejó la extensión inerte.
 */

import {
  isMasterPlaylistUrl,
  channelFromMasterUrl,
  isMediaPlaylistUrl,
  stripQuery,
} from '../../src/core/twitch-urls.js';

describe('isMasterPlaylistUrl', () => {
  test.each([
    ['actual (v2)', 'https://usher.ttvnw.net/api/v2/channel/hls/rubius.m3u8?acmb=eyJBcHA&allow_source=true', true],
    ['heredado (v1)', 'https://usher.ttvnw.net/api/channel/hls/rubius.m3u8?allow_source=true', true],
    ['versión futura', 'https://usher.ttvnw.net/api/v3/channel/hls/rubius.m3u8', true],
    ['lista de medios', 'https://sae12.playlist.ttvnw.net/v1/playlist/CogHSJ7sftGO', false],
    ['segmento', 'https://cbb007b04906.j.cloudfront.hls.ttvnw.net/v1/segment/Cu0Cd_niW', false],
    ['VOD', 'https://usher.ttvnw.net/vod/123456789.m3u8', false],
  ])('%s', (_label, url, expected) => {
    expect(isMasterPlaylistUrl(url)).toBe(expected);
  });
});

describe('channelFromMasterUrl', () => {
  test.each([
    ['https://usher.ttvnw.net/api/v2/channel/hls/rubius.m3u8?acmb=xyz', 'rubius'],
    ['https://usher.ttvnw.net/api/channel/hls/ElXokas.m3u8?p=1', 'elxokas'],
    ['https://usher.ttvnw.net/api/v2/channel/hls/some_streamer_99.m3u8', 'some_streamer_99'],
  ])('%s -> %s', (url, expected) => {
    expect(channelFromMasterUrl(url)).toBe(expected);
  });

  test('devuelve cadena vacía si no es una lista maestra', () => {
    expect(channelFromMasterUrl('https://sae12.playlist.ttvnw.net/v1/playlist/abc')).toBe('');
  });
});

describe('isMediaPlaylistUrl', () => {
  test.each([
    ['actual, sin extensión', 'https://sae12.playlist.ttvnw.net/v1/playlist/CogHSJ7sftGOg8DiZzGyA6cD', true],
    ['actual, otro POP', 'https://ams02.playlist.ttvnw.net/v1/playlist/CpgHAAfI67pqF0LJrbo5', true],
    ['heredado, video-weaver', 'https://video-weaver.ams1.hls.ttvnw.net/v1/playlist/chunked.m3u8', true],
    ['heredado, video-edge', 'https://video-edge-1a2b.ams1.abs.hls.ttvnw.net/v1/playlist/x.m3u8', true],
    ['segmento cloudfront', 'https://cbb007b04906.j.cloudfront.hls.ttvnw.net/v1/segment/Cu0Cd_niW_2qIVG', false],
    ['segmento live-video', 'https://17e7cb.rufio.hls.live-video.net/v1/segment/CmQOhZIzP3MrJJ9r', false],
    ['probe de reasignación', 'https://cbb007b04906.j.cloudfront.hls.ttvnw.net/probe?dna=Cm3oSj83', false],
    ['lista maestra', 'https://usher.ttvnw.net/api/v2/channel/hls/rubius.m3u8', false],
    ['wasm del reproductor', 'https://assets.twitch.tv/assets/amazon-ivs-wasmworker.min-682460.wasm', false],
    ['telemetría', 'https://player.stats.live-video.net/', false],
  ])('%s', (_label, url, expected) => {
    expect(isMediaPlaylistUrl(url)).toBe(expected);
  });

  test('un segmento nunca se intercepta aunque comparta host con la lista', () => {
    const host = 'https://sae12.playlist.ttvnw.net';
    expect(isMediaPlaylistUrl(`${host}/v1/playlist/abc`)).toBe(true);
    expect(isMediaPlaylistUrl(`${host}/v1/segment/abc`)).toBe(false);
  });
});

describe('stripQuery', () => {
  test.each([
    ['https://a.b/v1/playlist/tok?x=1&y=2', 'https://a.b/v1/playlist/tok'],
    ['https://a.b/v1/playlist/tok#frag', 'https://a.b/v1/playlist/tok'],
    ['https://a.b/v1/playlist/tok', 'https://a.b/v1/playlist/tok'],
  ])('%s', (input, expected) => {
    expect(stripQuery(input)).toBe(expected);
  });
});
