/**
 * Obtención de la señal alternativa sin anuncios.
 *
 * Cadena completa (3 RTT): GQL PlaybackAccessToken -> usher (lista maestra) ->
 * video-weaver (lista de medios). Ejecutarla en el momento en que se detecta un
 * anuncio costaría cientos de milisegundos y el reproductor se quedaría sin
 * buffer. Por eso el diseño es **prefetch**: en cuanto se identifica el canal se
 * empieza a calentar la caché en segundo plano, de modo que cuando aparece el
 * marcador de anuncio la lista alternativa ya está en memoria y el camino
 * crítico se reduce a una lectura de caché (< 1 ms).
 *
 * Todas las cachés tienen TTL y todas las peticiones tienen `AbortController`
 * con timeout: no hay promesas colgadas ni entradas inmortales.
 */

import {
  GQL_ENDPOINT,
  USHER_ORIGIN,
  BACKUP_PLAYER_TYPES,
  FALLBACK_CLIENT_ID,
  TIMING,
} from './constants.js';
import { parseMasterPlaylist } from './m3u8.js';

const ACCESS_TOKEN_QUERY = `query PlaybackAccessToken($login: String!, $isLive: Boolean!, $playerType: String!) {
  streamPlaybackAccessToken(channelName: $login, params: {platform: "web", playerBackend: "mediaplayer", playerType: $playerType}) @include(if: $isLive) {
    value
    signature
  }
}`;

/**
 * @param {Object} deps
 * @param {typeof fetch} deps.fetchImpl  fetch nativo capturado antes del hook.
 * @param {() => number} [deps.now]
 * @param {() => string} [deps.clientId]  Client-ID capturado de la propia página.
 * @param {(msg:string, ...args:any[]) => void} [deps.log]
 */
export function createBackupSource({ fetchImpl, now = () => Date.now(), clientId, log = () => {} }) {
  /** @type {Map<string, {value:string, signature:string, playerType:string, at:number}>} */
  const tokenCache = new Map();
  /** @type {Map<string, {variants:any[], at:number}>} */
  const masterCache = new Map();
  /** @type {Map<string, {text:string, at:number}>} */
  const mediaCache = new Map();
  /** @type {Map<string, Promise<any>>} */
  const inflight = new Map();

  /**
   * Deduplica peticiones concurrentes con la misma clave. Imprescindible: el
   * worker puede pedir varias variantes a la vez durante un cambio de calidad.
   * @template T
   * @param {string} key
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  function once(key, fn) {
    const running = inflight.get(key);
    if (running) return running;
    const p = fn().finally(() => inflight.delete(key));
    inflight.set(key, p);
    return p;
  }

  /**
   * @param {string} url
   * @param {RequestInit} [init]
   * @returns {Promise<Response>}
   */
  async function request(url, init) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TIMING.NET_TIMEOUT);
    try {
      return await fetchImpl(url, { ...init, signal: ctrl.signal, credentials: 'omit' });
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Pide un token de reproducción con un `playerType` que no recibe inserción
   * de anuncios. Se prueban los candidatos en orden hasta obtener uno válido.
   *
   * @param {string} channel
   * @returns {Promise<{value:string, signature:string, playerType:string}|null>}
   */
  async function getToken(channel) {
    const cached = tokenCache.get(channel);
    if (cached && now() - cached.at < TIMING.TOKEN_TTL) return cached;

    return once(`token:${channel}`, async () => {
      const id = (clientId && clientId()) || FALLBACK_CLIENT_ID;
      for (let i = 0; i < BACKUP_PLAYER_TYPES.length; i++) {
        const playerType = BACKUP_PLAYER_TYPES[i];
        try {
          const res = await request(GQL_ENDPOINT, {
            method: 'POST',
            headers: { 'Client-ID': id, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              operationName: 'PlaybackAccessToken',
              query: ACCESS_TOKEN_QUERY,
              variables: { login: channel, isLive: true, playerType },
            }),
          });
          if (!res.ok) continue;
          const json = await res.json();
          const token = json?.data?.streamPlaybackAccessToken;
          if (!token?.value || !token?.signature) continue;
          const entry = { value: token.value, signature: token.signature, playerType, at: now() };
          tokenCache.set(channel, entry);
          return entry;
        } catch (err) {
          log('token error', playerType, err && err.message);
        }
      }
      return null;
    });
  }

  /**
   * Construye la URL de la lista maestra alternativa.
   *
   * Si se conoce la URL que el propio reproductor acaba de usar, se parte de
   * ella y solo se sustituyen el token y la firma. Así se heredan la versión de
   * la ruta (`/api/v2/...`) y los parámetros que Twitch use en ese momento, en
   * lugar de codificarlos aquí y quedar obsoletos en la siguiente migración.
   *
   * @param {string} channel
   * @param {{value:string, signature:string}} token
   * @param {string} [template] URL de lista maestra observada en la página.
   * @returns {string}
   */
  function buildMasterUrl(channel, token, template) {
    let url;
    try {
      url = new URL(template || '');
    } catch {
      url = new URL(`${USHER_ORIGIN}/api/v2/channel/hls/${encodeURIComponent(channel)}.m3u8`);
    }
    const params = url.searchParams;
    params.set('token', token.value);
    params.set('sig', token.signature);
    params.set('play_session_id', randomHex(32));
    params.set('p', String((Math.random() * 1e7) | 0));
    params.set('allow_source', 'true');
    params.set('allow_audio_only', 'true');
    params.set('fast_bread', 'true');
    params.set('playlist_include_framerate', 'true');
    params.set('reassignments_supported', 'true');
    if (!params.has('supported_codecs')) params.set('supported_codecs', 'avc1');
    if (!params.has('player_backend')) params.set('player_backend', 'mediaplayer');
    return url.href;
  }

  /**
   * @param {string} channel
   * @param {string} [template] URL de lista maestra observada en la página.
   * @returns {Promise<Array<any>|null>} Variantes de la lista maestra alternativa.
   */
  async function getVariants(channel, template) {
    const cached = masterCache.get(channel);
    if (cached && now() - cached.at < TIMING.MASTER_TTL) return cached.variants;

    return once(`master:${channel}`, async () => {
      const token = await getToken(channel);
      if (!token) return null;
      try {
        const res = await request(buildMasterUrl(channel, token, template));
        if (!res.ok) return null;
        const variants = parseMasterPlaylist(await res.text());
        if (variants.length === 0) return null;
        masterCache.set(channel, { variants, at: now() });
        return variants;
      } catch (err) {
        log('master error', err && err.message);
        return null;
      }
    });
  }

  /**
   * Selecciona la variante alternativa equivalente a la que se está
   * reproduciendo. La coincidencia por nombre de grupo (`chunked`, `720p60`…)
   * es exacta; si falla, se elige la de bitrate más próximo. Esto es lo que
   * garantiza que el empalme conserve resolución, framerate y bitrate.
   *
   * @param {Array<any>} variants
   * @param {{name?:string, bandwidth?:number, resolution?:string}} hint
   * @returns {any|null}
   */
  function pickVariant(variants, hint) {
    if (!variants || variants.length === 0) return null;

    // Nunca se empalma con la pista de solo audio: sustituiría el vídeo por una
    // imagen congelada, que es peor que el propio anuncio. Las variantes de
    // audio son las que no declaran RESOLUTION.
    const withVideo = variants.filter((v) => v.resolution);
    const pool = withVideo.length > 0 ? withVideo : variants;

    if (hint?.name) {
      const byName = pool.find((v) => v.group === hint.name || v.name === hint.name);
      if (byName) return byName;
    }
    if (hint?.resolution) {
      const byResolution = pool.find((v) => v.resolution === hint.resolution);
      if (byResolution) return byResolution;
    }

    // De mayor a menor ancho de banda. Ordenar es imprescindible: el orden en
    // que Twitch lista las variantes es arbitrario —la 1080p puede aparecer la
    // última y la 480p la primera—, así que `variants[0]` no significa nada.
    const ranked = pool.slice().sort((a, b) => (b.bandwidth || 0) - (a.bandwidth || 0));

    if (hint?.bandwidth) {
      // La más ajustada de entre las que igualan o superan la calidad actual.
      // Se evita bajar de calidad mientras exista alternativa: la degradación
      // se mantiene durante todo el bloque publicitario y el espectador la ve.
      const atLeast = ranked.filter((v) => (v.bandwidth || 0) >= hint.bandwidth);
      if (atLeast.length > 0) return atLeast[atLeast.length - 1];
      return ranked[0];
    }

    // Sin pista de calidad, la mejor disponible.
    return ranked[0];
  }

  /**
   * Lectura síncrona de la caché: es el único acceso en el camino crítico.
   * @param {string} channel
   * @param {string} variantKey
   * @returns {string|null}
   */
  function peek(channel, variantKey) {
    const entry = mediaCache.get(`${channel}|${variantKey}`);
    if (!entry) return null;
    if (now() - entry.at > TIMING.BACKUP_TTL * 4) return null; // demasiado rancia
    return entry.text;
  }

  /**
   * Refresca la lista de medios alternativa. Se invoca desde el bucle de
   * calentamiento, nunca de forma bloqueante desde el interceptor.
   *
   * @param {string} channel
   * @param {{name?:string, bandwidth?:number, resolution?:string}} hint
   * @param {string} [template] URL de lista maestra observada en la página.
   * @returns {Promise<string|null>}
   */
  async function refresh(channel, hint, template) {
    const variantKey = hint?.name || hint?.resolution || 'auto';
    const key = `${channel}|${variantKey}`;
    const cached = mediaCache.get(key);
    if (cached && now() - cached.at < TIMING.BACKUP_TTL) return cached.text;

    return once(`media:${key}`, async () => {
      const variants = await getVariants(channel, template);
      const variant = pickVariant(variants, hint);
      if (!variant) return null;
      try {
        const res = await request(variant.uri);
        if (!res.ok) {
          if (res.status === 403 || res.status === 404) {
            // Token o asignación caducados: se fuerza la renovación completa.
            tokenCache.delete(channel);
            masterCache.delete(channel);
          }
          return null;
        }
        const text = await res.text();
        mediaCache.set(key, { text, at: now() });
        return text;
      } catch (err) {
        log('media error', err && err.message);
        return null;
      }
    });
  }

  /** Libera toda la memoria asociada a un canal. */
  function forget(channel) {
    tokenCache.delete(channel);
    masterCache.delete(channel);
    for (const key of mediaCache.keys()) {
      if (key.startsWith(`${channel}|`)) mediaCache.delete(key);
    }
  }

  /** Vacía todo (se usa al descargar la página y en los tests). */
  function dispose() {
    tokenCache.clear();
    masterCache.clear();
    mediaCache.clear();
    inflight.clear();
  }

  return { getToken, getVariants, pickVariant, peek, refresh, forget, dispose };
}

/**
 * @param {number} len
 * @returns {string}
 */
function randomHex(len) {
  const bytes = new Uint8Array(len / 2);
  (globalThis.crypto || globalThis.msCrypto).getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0');
  return out;
}
