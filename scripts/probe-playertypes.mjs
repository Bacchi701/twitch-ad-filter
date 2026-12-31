/**
 * Diagnóstico: ¿sigue existiendo una señal sin anuncios en algún `playerType`?
 *
 * Toda la arquitectura de sustitución depende de que Twitch NO inserte
 * publicidad en ciertos backends internos. Si ese hueco se cerró, el empalme
 * nunca encuentra señal limpia y cada pre-roll acaba en `failOpen`, es decir,
 * el anuncio se ve. Este script lo comprueba de forma directa y sin navegador.
 *
 * Cada token nuevo equivale a una reconexión: es justo el momento en que Twitch
 * sirve el pre-roll, así que basta con repetir la petición varias veces.
 *
 *   node scripts/probe-playertypes.mjs --channels a,b,c --rounds 3
 */

import { FALLBACK_CLIENT_ID, BACKUP_PLAYER_TYPES } from '../src/core/constants.js';
import { parseMasterPlaylist, parseMediaPlaylist } from '../src/core/m3u8.js';
import { markAdSegments } from '../src/core/ad-detect.js';

const GQL = 'https://gql.twitch.tv/gql';
const USHER = 'https://usher.ttvnw.net';

const QUERY = `query PlaybackAccessToken($login: String!, $isLive: Boolean!, $playerType: String!) {
  streamPlaybackAccessToken(channelName: $login, params: {platform: "web", playerBackend: "mediaplayer", playerType: $playerType}) @include(if: $isLive) {
    value
    signature
  }
}`;

const flag = (name, dflt) => {
  const i = process.argv.indexOf(name);
  return i === -1 ? dflt : process.argv[i + 1];
};

const hex = (n) =>
  [...crypto.getRandomValues(new Uint8Array(n / 2))]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');

async function gql(body) {
  const res = await fetch(GQL, {
    method: 'POST',
    headers: { 'Client-ID': FALLBACK_CLIENT_ID, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`gql ${res.status}`);
  return res.json();
}

/** Canales en directo, ordenados por audiencia. */
async function discover(count) {
  const json = await gql({
    query: `query { streams(first: ${count}) { edges { node { broadcaster { login } } } } }`,
  });
  const edges = json?.data?.streams?.edges || [];
  return edges.map((e) => e?.node?.broadcaster?.login).filter(Boolean);
}

async function token(channel, playerType) {
  const json = await gql({
    operationName: 'PlaybackAccessToken',
    query: QUERY,
    variables: { login: channel, isLive: true, playerType },
  });
  const t = json?.data?.streamPlaybackAccessToken;
  if (!t?.value || !t?.signature) return null;
  return t;
}

/**
 * Descarga la lista de medios de mayor calidad y cuenta segmentos de anuncio.
 * @returns {Promise<{ok:boolean, reason?:string, adSegments?:number, total?:number, markers?:string[]}>}
 */
async function probe(channel, playerType) {
  const t = await token(channel, playerType);
  if (!t) return { ok: false, reason: 'sin token' };

  const url = new URL(`${USHER}/api/v2/channel/hls/${channel}.m3u8`);
  const p = url.searchParams;
  p.set('token', t.value);
  p.set('sig', t.signature);
  p.set('play_session_id', hex(32));
  p.set('allow_source', 'true');
  p.set('allow_audio_only', 'true');
  p.set('fast_bread', 'true');
  p.set('playlist_include_framerate', 'true');
  p.set('reassignments_supported', 'true');
  p.set('supported_codecs', 'avc1');
  p.set('player_backend', 'mediaplayer');
  p.set('p', String((Math.random() * 1e7) | 0));

  const masterRes = await fetch(url.href);
  if (!masterRes.ok) return { ok: false, reason: `usher ${masterRes.status}` };
  const variants = parseMasterPlaylist(await masterRes.text());
  if (!variants.length) return { ok: false, reason: 'maestra vacía' };

  const mediaRes = await fetch(variants[0].uri);
  if (!mediaRes.ok) return { ok: false, reason: `media ${mediaRes.status}` };
  const text = await mediaRes.text();
  const playlist = parseMediaPlaylist(text);
  const det = markAdSegments(playlist);

  const markers = text
    .split('\n')
    .filter((l) => /stitched-ad|CUE-OUT|X-TV-TWITCH-AD/i.test(l))
    .slice(0, 2)
    .map((l) => l.slice(0, 110));

  return {
    ok: true,
    adSegments: det.adSegments,
    total: playlist.segments.length,
    markers,
  };
}

const rounds = Number(flag('--rounds', '3'));
let channels = (flag('--channels', '') || '').split(',').filter(Boolean);
if (!channels.length) channels = await discover(Number(flag('--discover', '6')));

console.log(`Canales: ${channels.join(', ')}`);
console.log(`Rondas por canal: ${rounds}  (cada ronda = token nuevo = reconexión)\n`);

const types = ['site', ...BACKUP_PLAYER_TYPES];
const tally = Object.fromEntries(types.map((t) => [t, { ads: 0, clean: 0, fail: 0, adSegs: 0 }]));

for (const channel of channels) {
  for (let r = 0; r < rounds; r++) {
    const row = [];
    for (const type of types) {
      let out;
      try {
        out = await probe(channel, type);
      } catch (err) {
        out = { ok: false, reason: String(err.message).slice(0, 24) };
      }
      const cell = tally[type];
      if (!out.ok) {
        cell.fail++;
        row.push(`${type}=✗${out.reason}`);
      } else if (out.adSegments > 0) {
        cell.ads++;
        cell.adSegs += out.adSegments;
        row.push(`${type}=ANUNCIO(${out.adSegments}/${out.total})`);
      } else {
        cell.clean++;
        row.push(`${type}=limpio`);
      }
    }
    console.log(`  ${channel} r${r + 1}: ${row.join('  ')}`);
  }
}

console.log('\n=== RESUMEN ===');
for (const type of types) {
  const c = tally[type];
  const n = c.ads + c.clean;
  const pct = n ? Math.round((c.ads / n) * 100) : 0;
  console.log(
    `  ${type.padEnd(20)} con anuncio ${String(c.ads).padStart(3)}/${String(n).padStart(3)} (${pct}%)  segmentos-anuncio=${c.adSegs}  fallos=${c.fail}`,
  );
}
