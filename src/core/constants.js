/**
 * Constantes compartidas entre el worker inyectado, el content script y el
 * service worker. Sin dependencias: este módulo se empaqueta dentro del worker
 * de Twitch, donde no existe `chrome.*` ni `window`.
 */

/** Prefijo de namespace para todos los mensajes cruzados (worker <-> page <-> extensión). */
export const NS = 'ttvab';

/* global __BUILD_TOKEN__ */
/**
 * Token aleatorio de cada build (`rollup.config.mjs`), el mismo para todos sus
 * bundles. Fuera del build (pruebas unitarias) vale `dev`.
 */
export const BUILD_TOKEN = typeof __BUILD_TOKEN__ !== 'undefined' ? __BUILD_TOKEN__ : 'dev';

/**
 * ISOLATED -> MAIN: el canal de control, en `document_start`.
 * Lleva el token del build. Va aparte de `MSG` para que solo lo empaqueten el
 * puente y el injector: el payload que se antepone a cada worker no lo lleva
 * (el minificador no poda propiedades de un objeto). El token no es la
 * defensa principal (lo es la escucha en captura, primera de la ventana, que
 * además exige `isTrusted`); solo evita que se adivine el nombre.
 */
export const CONTROL_MSG = `${NS}:control:${BUILD_TOKEN}`;

export const MSG = {
  /** MAIN world -> worker inyectado: mapa video-weaver -> canal. */
  WEAVER_MAP: `${NS}:weaver-map`,
  /** MAIN world -> worker inyectado: cabeceras GQL capturadas de la propia página. */
  GQL_CONTEXT: `${NS}:gql-context`,
  /** worker inyectado -> MAIN world: métricas y eventos agregados. */
  METRICS: `${NS}:metrics`,
  /** worker inyectado -> MAIN world: lote de eventos del diagnóstico. */
  DIAG: `${NS}:diag`,
  /** ISOLATED world -> service worker (chrome.runtime.sendMessage). */
  RUNTIME_METRICS: `${NS}:runtime-metrics`,
  RUNTIME_GET_STATE: `${NS}:runtime-get-state`,
  RUNTIME_SET_ENABLED: `${NS}:runtime-set-enabled`,
  RUNTIME_RESET_STATS: `${NS}:runtime-reset-stats`,
  /** ISOLATED world -> service worker: lote de eventos del diagnóstico. */
  RUNTIME_DIAG: `${NS}:runtime-diag`,
  /** Popup -> service worker (solo páginas de la extensión): diagnóstico. */
  RUNTIME_SET_DIAG: `${NS}:runtime-set-diag`,
  RUNTIME_GET_DIAG: `${NS}:runtime-get-diag`,
  RUNTIME_CLEAR_DIAG: `${NS}:runtime-clear-diag`,
  /** Puente -> worker, por su puerto privado: configuración. */
  CONFIG: `${NS}:config`,
  /** MAIN -> worker: su puerto privado, en el primer mensaje. */
  PORT: `${NS}:port`,
  /** Puente -> service worker: configuración vigente (sustituye a leer storage). */
  RUNTIME_GET_CONFIG: `${NS}:runtime-get-config`,
  /** Service worker -> puentes (tabs.sendMessage): la configuración cambió. */
  RUNTIME_CONFIG: `${NS}:runtime-config`,
};

/* global __GQL_ENDPOINT__, __USHER_ORIGIN__ */

/**
 * Endpoints reales. El bundler los sustituye por los del servidor simulado en
 * los builds de pruebas e2e (`E2E=1`) y por los valores de producción en
 * cualquier otro caso.
 */
export const GQL_ENDPOINT =
  typeof __GQL_ENDPOINT__ !== 'undefined' ? __GQL_ENDPOINT__ : 'https://gql.twitch.tv/gql';

/**
 * Client-ID público del reproductor web anónimo. No es un secreto: viaja en
 * texto plano en cada petición del propio twitch.tv. Se usa solo como fallback
 * cuando no se ha podido capturar el Client-ID real de la página.
 */
export const FALLBACK_CLIENT_ID = 'kimne78kx3ncx6brgo4mv6wki5h1ko';

/** Host de la API que firma las listas maestras HLS. */
export const USHER_ORIGIN =
  typeof __USHER_ORIGIN__ !== 'undefined' ? __USHER_ORIGIN__ : 'https://usher.ttvnw.net';

/**
 * Tipos de reproductor usados para pedir un token alternativo. Se prueban en
 * orden; todos son backends internos que no reciben inserción de anuncios
 * (stitching) en el manifiesto.
 *
 * El orden importa tanto como la lista, porque **no todos ofrecen las mismas
 * calidades**. Medido contra producción:
 *
 *   embed               1080p · 720p · 480p · 360p · 160p   (escalera completa)
 *   thunderdome                       480p · 360p · 160p
 *   picture-by-picture                       360p · 160p
 *   autoplay                                 360p · 160p · solo audio
 *
 * `embed` va primero por eso: es el único que permite empalmar sin degradar la
 * imagen. Con `thunderdome` en cabeza, cualquier anuncio dejaba al espectador
 * clavado en 480p durante todo el bloque. Los demás quedan como red de
 * seguridad: peor calidad es preferible a ver el anuncio.
 */
export const BACKUP_PLAYER_TYPES = ['embed', 'thunderdome', 'picture-by-picture', 'autoplay'];

/**
 * Contadores que viajan del worker al popup, acumulándose por el camino.
 *
 * Es una sola lista y no tres porque la ruta atraviesa tres módulos —worker,
 * puente del mundo aislado y service worker— y cada uno filtraba por su propia
 * copia. Basta con olvidar uno para que el contador desaparezca en silencio:
 * así se perdió `failOpen`, que salía cero tanto si no había fugas como si las
 * había todas, dejando el diagnóstico ciego justo donde más falta hacía.
 */
export const COUNTERS = [
  'playlists',
  'adsBlocked',
  'segmentsReplaced',
  'segmentsRemoved',
  'backupHits',
  'backupMisses',
  'failOpen',
  /**
   * Listas de medios cuya URL no está en ninguna maestra vista por el worker
   * («variante desconocida», §4.3): pasan sin tocar. Canario para la prueba
   * con anuncios forzados (la previa 7 vio 0 de 4.820).
   */
  'unknownVariant',
];

/** Tiempos (ms). Ajustados para mantener el camino crítico por debajo de 50 ms. */
export const TIMING = {
  /** Vida útil del token de acceso alternativo. */
  TOKEN_TTL: 5 * 60 * 1000,
  /** Vida útil de la lista maestra alternativa (contiene URLs firmadas). */
  MASTER_TTL: 60 * 1000,
  /** Micro-caché de la lista de medios alternativa: los segmentos duran ~2 s. */
  BACKUP_TTL: 1200,
  /** Periodo del prefetch en segundo plano mientras el stream está activo. */
  WARM_INTERVAL: 1800,
  /** Timeout duro de cualquier petición de red auxiliar. */
  NET_TIMEOUT: 4000,
  /** Ventana sin marcadores de anuncio tras la cual se vuelve al origen. */
  AD_COOLDOWN: 6000,
  /** Periodo de volcado de métricas hacia la extensión. */
  METRICS_FLUSH: 5000,
};

/** Límites duros de memoria: todas las estructuras son acotadas (LRU). */
export const LIMITS = {
  WEAVER_MAP: 32,
  SEEN_URIS: 64,
  CHANNEL_STATES: 8,
  LATENCY_SAMPLES: 128,
};

/** Estados de la máquina de estados por canal. */
export const MODE = {
  PASSTHROUGH: 'passthrough',
  BACKUP: 'backup',
  STRIP: 'strip',
};
