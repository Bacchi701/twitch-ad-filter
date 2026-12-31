/**
 * Autocomprobación en ejecución: antes de
 * responder, la ventana nueva de una variante se compara con la anterior. Solo
 * decide la caída (fail-open dentro de una pausa, DEGRADED fuera) y cuenta;
 * las pruebas usan un verificador independiente (`tests/unit/helpers/`).
 *
 * Trabaja sobre las entradas de la ventana (las de `publisher.js`), no sobre el
 * texto: lo que comprueba es el plan de numeración, que es lo que el texto
 * no deja ver si una fuente cambia.
 *
 * Códigos:
 *  - `vacia`: la respuesta no trae ningún segmento.
 *  - `consecutivas`: dos `out` seguidos de la ventana no son consecutivos.
 *  - `d.monotonia`: la cabeza (`MEDIA-SEQUENCE`) baja.
 *  - `d.contenido`: un `out` que sigue en la ventana cambia de contenido.
 *  - `d-prima.cc`: cambia el *cc* de un `out` que sigue en la ventana.
 *  - `d-prima.ds`: la DS no sube exactamente por las discontinuidades que salen.
 *  - `a.cabeza`: sale por la cabeza más contenido que el tiempo transcurrido
 *    más la mayor duración de la ventana (solo en ventanas construidas).
 *  - `I7`: un anuncio nuevo fuera de fail-open.
 *
 * Puro y sin dependencias.
 */

/**
 * @typedef {{out:number, key:string, disc:boolean, ad:boolean, duration:number}} CheckedEntry
 * @typedef {{entries: CheckedEntry[], ds:number, dsOn:boolean, at:number}} CheckedWindow
 */

/** cc de cada `out`: la DS más las discontinuidades anteriores (incluida la suya). */
function ccOf(win) {
  const map = new Map();
  let cc = win.ds;
  for (const e of win.entries) {
    if (e.disc) cc++;
    map.set(e.out, cc);
  }
  return map;
}

/**
 * @param {CheckedWindow|null} prev  La ventana anterior de la misma variante.
 * @param {CheckedWindow} next
 * @param {{allowAds:boolean, built:boolean}} opts
 * @returns {string[]} Códigos de las violaciones, sin repetir.
 */
export function checkWindow(prev, next, { allowAds, built }) {
  const found = new Set();
  const entries = next.entries;
  if (entries.length === 0) {
    found.add('vacia');
    return [...found];
  }
  for (let i = 1; i < entries.length; i++) {
    if (entries[i].out !== entries[i - 1].out + 1) found.add('consecutivas');
  }
  const lastPrev = prev && prev.entries.length > 0 ? prev.entries[prev.entries.length - 1].out : null;
  for (const e of entries) {
    if (e.ad && !allowAds && (lastPrev === null || e.out > lastPrev)) found.add('I7');
  }
  if (!prev || prev.entries.length === 0) return [...found];

  const head = entries[0].out;
  const prevHead = prev.entries[0].out;
  if (head < prevHead) found.add('d.monotonia');

  // (d') solo cuando las dos llevan DS: mientras no se ha publicado ninguna
  // discontinuidad propia, la lista es la de Twitch, que nunca la envía.
  const strictCc = prev.dsOn === true && next.dsOn === true;
  const before = new Map(prev.entries.map((e) => [e.out, e]));
  const ccBefore = ccOf(prev);
  const ccNow = ccOf(next);
  for (const e of entries) {
    const old = before.get(e.out);
    if (!old) continue;
    if (old.key !== e.key) found.add('d.contenido');
    if (strictCc && ccBefore.get(e.out) !== ccNow.get(e.out)) found.add('d-prima.cc');
  }

  const departed = prev.entries.filter((e) => e.out < head);
  const departedDiscs = departed.filter((e) => e.disc).length;
  if (strictCc && next.ds !== prev.ds + departedDiscs) found.add('d-prima.ds');

  if (built) {
    const elapsed = Math.max(0, next.at - prev.at);
    const slack = Math.max(...entries.map((e) => e.duration));
    const out = departed.reduce((acc, e) => acc + e.duration, 0);
    if (out > elapsed + slack + 1e-6) found.add('a.cabeza');
  }
  return [...found];
}
