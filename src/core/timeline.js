/**
 * Línea temporal de una sesión de reproducción: la
 * numeración publicada `out` y las anclas por URL de lista.
 *
 * Hay dos maneras de numerar, y la sesión usa una u otra según de dónde salga
 * lo que publica:
 *
 *  - por *g* (la alternativa en sustitución): `out = g + K`;
 *  - por la secuencia local de site (`MEDIA-SEQUENCE` + índice), cuando se
 *    publica site: `out = local + Kloc`. La numeración local de Twitch es
 *    coherente entre variantes y cuenta también los anuncios, así que es la
 *    que sirve para el fail-open, y con `Kloc = 0` es exactamente la de Twitch.
 *
 * Cada cambio de manera, o un hueco que ninguna fuente cubre, abre una época
 * nueva con su desplazamiento, elegido por la primera variante que publica en
 * ella para que su numeración siga consecutiva. Las demás variantes usan la
 * misma época: así el mismo `out` es el mismo contenido en todas (I4).
 *
 * Es puro: sin reloj, sin red y con todas las estructuras acotadas.
 */

/** Anclas por URL de lista que se guardan como mucho. */
export const MAX_ANCHORS = 16;

/** `out` recordados por sesión para comprobar que no cambian de contenido. */
export const MAX_IDENTITIES = 512;

/**
 * @typedef {{mode:'g'|'local', offset:number, id:number}} Epoch
 */

/**
 * Claves de contenido: `g:<g>` (directo con g), `a:<local>` (anuncio de site)
 * y `l:<local>` (directo de site sin g). Dos claves chocan si son distintas,
 * salvo directo con g frente a directo de site sin g, que no se pueden comparar.
 * @param {string} a
 * @param {string} b
 */
export function clash(a, b) {
  if (a === b) return false;
  const pair = a[0] + b[0];
  return pair !== 'gl' && pair !== 'lg';
}

/**
 * @returns {{
 *   readonly epoch: Epoch|null,
 *   open(mode: 'g'|'local', offset: number): Epoch,
 *   outOf(epoch: Epoch, entry: {g:number|null, local:number}): number|null,
 *   last(mode: 'g'|'local'): Epoch|null,
 *   snapshot(): {epoch: Epoch|null, g: Epoch|null, local: Epoch|null},
 *   restore(snap: {epoch: Epoch|null, g: Epoch|null, local: Epoch|null}): void,
 *   remember(out: number, key: string): boolean,
 *   conflicts(out: number, key: string): boolean,
 *   identity(out: number): string|undefined,
 * }}
 */
export function createTimeline() {
  /** @type {Epoch|null} */
  let epoch = null;
  let seq = 0;
  /** La última época de cada manera: una variante que llega en frío la reutiliza. */
  /** @type {{g: Epoch|null, local: Epoch|null}} */
  const lastOf = { g: null, local: null };
  /** @type {Map<number, string>} */
  const identities = new Map();
  return {
    get epoch() {
      return epoch;
    },
    /** @param {'g'|'local'} mode */
    last(mode) {
      return lastOf[mode] || null;
    },
    /** Estado de las épocas, para deshacer las que abra una respuesta que se descarta. */
    snapshot() {
      return { epoch, g: lastOf.g, local: lastOf.local };
    },
    /** @param {{epoch: Epoch|null, g: Epoch|null, local: Epoch|null}} snap */
    restore(snap) {
      epoch = snap.epoch;
      lastOf.g = snap.g;
      lastOf.local = snap.local;
    },
    open(mode, offset) {
      if (mode !== 'g' && mode !== 'local') throw new TypeError('mode');
      if (!Number.isSafeInteger(offset)) throw new RangeError('offset');
      epoch = Object.freeze({ mode, offset, id: ++seq });
      lastOf[mode] = epoch;
      return epoch;
    },
    outOf(e, entry) {
      const base = e.mode === 'g' ? entry.g : entry.local;
      if (!Number.isSafeInteger(base)) return null;
      const out = base + e.offset;
      return Number.isSafeInteger(out) && out >= 0 ? out : null;
    },
    /** Anota qué contenido tiene un `out` (la primera vez). Devuelve false si choca con lo anotado. */
    remember(out, key) {
      const known = identities.get(out);
      if (known === undefined) {
        if (identities.size >= MAX_IDENTITIES) identities.delete(identities.keys().next().value);
        identities.set(out, key);
        return true;
      }
      return !clash(known, key);
    },
    /** ¿Choca `key` con lo que ya se publicó en ese `out` (en cualquier variante)? */
    conflicts(out, key) {
      const known = identities.get(out);
      return known !== undefined && clash(known, key);
    },
    identity(out) {
      return identities.get(out);
    },
  };
}

/**
 * Anclas de numeración por URL de lista de variante: viven lo que el worker y
 * sobreviven a las sesiones. Si una maestra nueva devuelve una URL ya
 * publicada, la numeración sigue desde su ancla y nunca retrocede (H-01).
 *
 * @param {{capacity?: number}} [options]
 */
export function createAnchors({ capacity = MAX_ANCHORS } = {}) {
  /** @type {Map<string, {lastOut:number, ds:number, dsOn:boolean, localOffset:number|null, inputMs:number|null}>} */
  const anchors = new Map();
  return {
    /** @param {string} url */
    get(url) {
      return anchors.get(url) || null;
    },
    /**
     * @param {string} url
     * @param {{lastOut:number, ds:number, dsOn:boolean, localOffset:number|null, inputMs:number|null}} anchor
     */
    set(url, anchor) {
      if (typeof url !== 'string' || url === '') return;
      anchors.delete(url);
      if (anchors.size >= capacity) anchors.delete(anchors.keys().next().value);
      anchors.set(url, { ...anchor });
    },
    get size() {
      return anchors.size;
    },
  };
}
