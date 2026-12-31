/**
 * Identidad g de la extensión (`src/core/identity.js`; diseño §4.4
 * y la fila del incremento 3 de §7.2).
 *
 * Lo esperado no sale del propio cálculo:
 *
 *   - las etiquetas de verdad de `tests/fixtures/etiquetas/` (hechas aparte,
 *     antes de este código) dicen qué entrada es anuncio: son el predicado
 *     `isAd` de estas pruebas, no el detector de la extensión;
 *   - en las series que comparten rutas entre fuentes, la misma ruta de
 *     directo tiene que tener el mismo g en site y en embed;
 *   - una PREFETCH y el segmento en que se convierte en la lista siguiente
 *     (en TS, la misma URI) tienen el mismo g.
 */

import { readFileSync } from 'node:fs';
import { parseMediaPlaylist } from '../../src/core/m3u8.js';
import { G_WINDOW, ROUTE_MEMORY_CAPACITY, assignG, createRouteMemory, learnRoutes } from '../../src/core/identity.js';

const FIXTURES = new URL('../fixtures/', import.meta.url);
const leer = (relativa) => readFileSync(new URL(relativa, FIXTURES), 'utf8');
const leerJson = (relativa) => JSON.parse(leer(relativa));

/** Las listas de medios con etiquetas, en el orden del índice: `{fixture, carpeta, archivo, texto, verdad}`. */
const ETIQUETADAS = (() => {
  const indice = leerJson('etiquetas/indice.json');
  const archivos = new Map();
  return indice.listas
    .filter((fila) => fila.fixture.includes('/'))
    .map((fila) => {
      if (!archivos.has(fila.etiquetas)) archivos.set(fila.etiquetas, leerJson(`etiquetas/${fila.etiquetas}`));
      const [carpeta, archivo] = fila.fixture.split('/');
      return { fixture: fila.fixture, carpeta, archivo, texto: leer(fila.fixture), verdad: archivos.get(fila.etiquetas).listas[archivo] };
    })
    .filter((lista) => lista.verdad.tipo === 'medios');
})();

const listasDe = (carpeta) => ETIQUETADAS.filter((lista) => lista.carpeta === carpeta);
const lista = (carpeta, archivo) => listasDe(carpeta).find((una) => una.archivo === archivo);
const fuenteDe = (archivo) => (archivo.startsWith('site-') ? 'site' : 'alt');

/** Una dudosa se lee con su propuesta (LEEME de las etiquetas, «Uso en una prueba»). */
const esAnuncio = (entrada) => (entrada.propuesta ?? entrada.etiqueta) === 'anuncio';

/**
 * Los predicados de anuncio de una lista, sacados de sus etiquetas. Las
 * entradas de las etiquetas van en orden: primero los segmentos y después
 * las PREFETCH.
 */
function predicadosDe(verdad, playlist) {
  const entradas = verdad.entradas;
  expect(entradas.length).toBe(playlist.segments.length + playlist.prefetch.length);
  return {
    isAd: (_seg, i) => esAnuncio(entradas[i]),
    isAdPrefetch: (k) => esAnuncio(entradas[playlist.segments.length + k]),
  };
}

/** Para las series sin etiquetas: la regla principal del detector, el título del EXTINF. */
const porTitulo = (seg) => {
  const extinf = seg.tags.find((tag) => tag.startsWith('#EXTINF:'));
  const coma = extinf === undefined ? -1 : extinf.indexOf(',');
  const titulo = coma === -1 ? '' : extinf.slice(coma + 1).trim();
  return titulo !== '' && titulo !== 'live';
};

/**
 * Recorre una serie como lo haría el worker: una memoria por fuente (aquí,
 * una variante y una sesión de usher por fuente), que aprende de cada lista.
 * `lastPublishedG` es el último g de segmento visto en esa fuente, igual que
 * el `ultimoG` del evaluador, para poder compararlos.
 */
function recorrer(listas, { conMemoria = true } = {}) {
  const estado = { site: { memory: createRouteMemory(), last: null }, alt: { memory: createRouteMemory(), last: null } };
  return listas.map(({ fixture, archivo, texto, verdad }) => {
    const source = fuenteDe(archivo);
    const playlist = parseMediaPlaylist(texto);
    const predicados = verdad ? predicadosDe(verdad, playlist) : { isAd: porTitulo };
    const suyo = estado[source];
    const result = assignG(playlist, { source, ...predicados, memory: conMemoria ? suyo.memory : undefined, lastPublishedG: conMemoria ? suyo.last : null });
    if (conMemoria) learnRoutes(suyo.memory, playlist, result);
    for (const g of result.segments) if (g !== null && (suyo.last === null || g > suyo.last)) suyo.last = g;
    return { fixture, archivo, source, playlist, result };
  });
}

/** ruta → conjunto de g, por fuente, solo de las entradas de directo. */
function gPorRuta(recorridas) {
  const mapa = { site: new Map(), alt: new Map() };
  const anotar = (source, ruta, g) => {
    if (!mapa[source].has(ruta)) mapa[source].set(ruta, new Set());
    mapa[source].get(ruta).add(g);
  };
  for (const { source, playlist, result } of recorridas) {
    playlist.segments.forEach((seg, i) => {
      if (result.segments[i] !== null) anotar(source, seg.uri, result.segments[i]);
    });
  }
  return mapa;
}

const rutaDePrefetch = (linea) => linea.slice('#EXT-X-TWITCH-PREFETCH:'.length);

describe('§7.2, incremento 3: g de site = g de embed en las series reales', () => {
  test.each([
    ['twitch-seq-identidad-site-embed', 10],
    ['twitch-seq-live-seq-cero', 5],
    ['twitch-seq-prefetch-anuncio', 5],
  ])('%s: toda ruta de directo que está en las dos fuentes tiene un solo g, y el mismo en las dos', (carpeta, minimo) => {
    const { site, alt } = gPorRuta(recorrer(listasDe(carpeta)));
    const comunes = [...site.keys()].filter((ruta) => alt.has(ruta));
    expect(comunes.length).toBeGreaterThanOrEqual(minimo);
    for (const ruta of comunes) {
      expect([ruta, site.get(ruta).size, alt.get(ruta).size]).toEqual([ruta, 1, 1]);
      expect([ruta, [...site.get(ruta)][0]]).toEqual([ruta, [...alt.get(ruta)][0]]);
    }
  });

  test('site tras el pre-roll: la MEDIA-SEQUENCE local (0) no sirve; la LIVE-SEQUENCE posicional numera el segmento que la sigue', () => {
    const [transicion] = recorrer([lista('twitch-seq-identidad-site-embed', 'site-00.m3u8')]);
    expect(transicion.playlist.mediaSequence).toBe(0);
    expect(transicion.result.segments).toEqual([...Array(16).fill(null), 29320, 29321, 29322, 29323]);
    expect(transicion.result.origins.segments).toEqual([...Array(16).fill(null), 'tag', 'tag', 'tag', 'tag']);
    expect(transicion.result.reasons).toEqual([]);
  });

  test('embed: g es MEDIA-SEQUENCE más índice, también sin su etiqueta de cabecera', () => {
    const embed = lista('twitch-seq-identidad-site-embed', 'embed-00.m3u8');
    const playlist = parseMediaPlaylist(embed.texto);
    const conEtiqueta = assignG(playlist, { source: 'alt', ...predicadosDe(embed.verdad, playlist) });
    const esperado = Array.from({ length: 14 }, (_, n) => 29307 + n);
    expect(conEtiqueta.segments).toEqual(esperado);
    // Sin la etiqueta de la cabecera queda la regla de la alternativa.
    const sinEtiqueta = parseMediaPlaylist(embed.texto.replace(/^#EXT-X-TWITCH-LIVE-SEQUENCE:.*\r?\n/m, ''));
    const porMediaSequence = assignG(sinEtiqueta, { source: 'alt', ...predicadosDe(embed.verdad, sinEtiqueta) });
    expect(porMediaSequence.segments).toEqual(esperado);
    expect(new Set(porMediaSequence.origins.segments)).toEqual(new Set(['media-sequence']));
    // Esa regla es de la alternativa: leída como de site, la misma lista no tiene g.
    expect(assignG(sinEtiqueta, { source: 'site', isAd: () => false }).segments).toEqual(Array(14).fill(null));
  });

  test('embed: una LIVE-SEQUENCE a mitad de la lista numera el segmento que la sigue y manda (twitch-seq-midroll-disc-alternativa)', () => {
    const playlist = parseMediaPlaylist(leer('twitch-seq-midroll-disc-alternativa/embed-058.m3u8'));
    const i = playlist.segments.findIndex((seg) => seg.tags.includes('#EXT-X-TWITCH-LIVE-SEQUENCE:5249'));
    expect(i).toBeGreaterThan(0);
    const { segments } = assignG(playlist, { source: 'alt', isAd: porTitulo });
    expect(segments[i]).toBe(5249);
    expect(segments[i - 1]).toBe(5248);
    // Y aquí es coherente con MEDIA-SEQUENCE más índice.
    expect(segments).toEqual(playlist.segments.map((_seg, n) => playlist.mediaSequence + n));
    // Si la etiqueta dijera otra cosa, mandaría la etiqueta.
    const otra = parseMediaPlaylist(leer('twitch-seq-midroll-disc-alternativa/embed-058.m3u8').replace('#EXT-X-TWITCH-LIVE-SEQUENCE:5249', '#EXT-X-TWITCH-LIVE-SEQUENCE:9000'));
    const conOtra = assignG(otra, { source: 'alt', isAd: porTitulo }).segments;
    expect(conOtra[i - 1]).toBe(5248);
    expect(conOtra.slice(i)).toEqual(conOtra.slice(i).map((_g, n) => 9000 + n));
  });
});

describe('§7.2, incremento 3: LIVE-SEQUENCE:0 rechazada (twitch-seq-live-seq-cero, anuncio → directo → anuncio)', () => {
  const serie = listasDe('twitch-seq-live-seq-cero');
  const delCero = (recorridas) => recorridas.find(({ archivo }) => archivo === 'site-01.m3u8');

  test('la etiqueta 0 se descarta, y consta por qué', () => {
    const { result } = delCero(recorrer(serie));
    expect(result.reasons.filter((r) => r.code.startsWith('tag-'))).toEqual([{ kind: 'segment', index: 16, code: 'tag-zero', value: 0 }]);
    expect(result.segments).not.toContain(0);
  });

  test('con memoria, los 12 de directo recuperan su g por la ruta y siguen por continuidad; los dos anuncios, sin g', () => {
    const recorridas = recorrer(serie);
    const { result } = delCero(recorridas);
    const forma = result.segments.map((g) => (g === null ? 'A' : 'C')).join('');
    expect(forma).toBe(`${'A'.repeat(16)}${'C'.repeat(12)}${'A'.repeat(3)}`);
    const directo = result.segments.slice(16, 28);
    expect(directo.map((g) => g - directo[0])).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    expect(directo[0]).toBe(3847);
    expect(result.origins.segments[16]).toBe('memory');
    // Los diez primeros salían como segmentos en site-00 y los dos últimos como sus PREFETCH (en TS, con la misma ruta):
    // todos los da la memoria. Sin las PREFETCH aprendidas, los dos últimos los daría la continuidad.
    expect(result.origins.segments.slice(16, 28)).toEqual(Array(12).fill('memory'));
    const memory = createRouteMemory();
    const site00 = parseMediaPlaylist(lista('twitch-seq-live-seq-cero', 'site-00.m3u8').texto);
    const deSite00 = assignG(site00, { source: 'site', ...predicadosDe(lista('twitch-seq-live-seq-cero', 'site-00.m3u8').verdad, site00) });
    learnRoutes(memory, site00, { ...deSite00, prefetch: deSite00.prefetch.map(() => null) });
    const site01 = parseMediaPlaylist(lista('twitch-seq-live-seq-cero', 'site-01.m3u8').texto);
    const sinPrefetch = assignG(site01, { source: 'site', ...predicadosDe(lista('twitch-seq-live-seq-cero', 'site-01.m3u8').verdad, site01), memory });
    expect(sinPrefetch.segments).toEqual(result.segments);
    expect(sinPrefetch.origins.segments.slice(16, 28)).toEqual([...Array(10).fill('memory'), 'continuity', 'continuity']);
    expect(result.reasons.filter((r) => r.code === 'no-g')).toEqual([]);
  });

  test('sin memoria no hay de dónde sacarlo: el directo se queda sin g, y se dice entrada por entrada', () => {
    const [{ result }] = recorrer([lista('twitch-seq-live-seq-cero', 'site-01.m3u8')], { conMemoria: false });
    expect(result.segments).toEqual(Array(31).fill(null));
    expect(result.reasons.filter((r) => r.code === 'no-g').map((r) => r.index)).toEqual(Array.from({ length: 12 }, (_, n) => 16 + n));
  });

  test('tras el colapso la etiqueta de cabecera vuelve a valer', () => {
    const { result } = recorrer(serie).find(({ archivo }) => archivo === 'site-02.m3u8');
    expect(result.reasons).toEqual([]);
    expect(result.segments).toEqual([...Array.from({ length: 11 }, (_, n) => 3848 + n), ...Array(6).fill(null)]);
  });
});

describe('§7.2, incremento 3: g de las PREFETCH (k = 0 y k = 1)', () => {
  test('tras una cola de directo: g del último segmento + 1 + k', () => {
    const [embed, site] = recorrer([lista('twitch-seq-identidad-site-embed', 'embed-00.m3u8'), lista('twitch-seq-identidad-site-embed', 'site-00.m3u8')]);
    expect(embed.result.prefetch).toEqual([29321, 29322]);
    expect(site.result.prefetch).toEqual([29324, 29325]);
  });

  test('una PREFETCH de anuncio no tiene g; las de directo de antes, sí (twitch-seq-prefetch-anuncio/site-01)', () => {
    const recorridas = recorrer(listasDe('twitch-seq-prefetch-anuncio'));
    const { result } = recorridas.find(({ archivo }) => archivo === 'site-01.m3u8');
    expect(result.segments).toEqual(Array.from({ length: 7 }, (_, n) => 13552 + n));
    expect(result.prefetch).toEqual([13559, 13560, null]);
  });

  test('una PREFETCH tras una DISCONTINUITY sin LIVE-SEQUENCE no tiene g aunque nadie la marque como anuncio', () => {
    // La misma lista sin predicado de PREFETCH: el corte basta.
    const playlist = parseMediaPlaylist(lista('twitch-seq-prefetch-anuncio', 'site-01.m3u8').texto);
    const result = assignG(playlist, { source: 'site', isAd: porTitulo });
    expect(result.prefetch).toEqual([13559, 13560, null]);
    expect(result.reasons).toEqual([{ kind: 'prefetch', index: 2, code: 'prefetch-after-cut' }]);
  });

  test('regreso del directo: tras el anuncio, DISCONTINUITY y LIVE-SEQUENCE, las PREFETCH son la LIVE-SEQUENCE final + k (twitch-seq-preroll/site-003)', () => {
    const { texto, verdad } = lista('twitch-seq-preroll', 'site-003.m3u8');
    const playlist = parseMediaPlaylist(texto);
    const etiqueta = playlist.dangling.find((linea) => linea.startsWith('#EXT-X-TWITCH-LIVE-SEQUENCE:'));
    expect(etiqueta).toBeDefined();
    const final = Number(etiqueta.split(':')[1]);
    expect(playlist.segments.every((seg) => porTitulo(seg))).toBe(true);
    const result = assignG(playlist, { source: 'site', ...predicadosDe(verdad, playlist) });
    expect(result.segments.every((g) => g === null)).toBe(true);
    expect(result.prefetch).toEqual([final, final + 1]);
    // Y sin predicado de PREFETCH, igual: la etiqueta tras el corte las numera.
    expect(assignG(playlist, { source: 'site', isAd: porTitulo }).prefetch).toEqual([final, final + 1]);
  });

  test.each([...new Set(ETIQUETADAS.map(({ carpeta }) => carpeta))].map((carpeta) => [carpeta]))('%s: una PREFETCH y el segmento en que se convierte (la misma URI en TS) tienen el mismo g', (carpeta) => {
    const recorridas = recorrer(listasDe(carpeta));
    for (const source of ['site', 'alt']) {
      const deSegmento = new Map();
      const dePrefetch = new Map();
      for (const { source: suya, playlist, result } of recorridas) {
        if (suya !== source) continue;
        playlist.segments.forEach((seg, i) => result.segments[i] !== null && deSegmento.set(seg.uri, result.segments[i]));
        playlist.prefetch.forEach((linea, k) => result.prefetch[k] !== null && dePrefetch.set(rutaDePrefetch(linea), result.prefetch[k]));
      }
      for (const [ruta, g] of dePrefetch) if (deSegmento.has(ruta)) expect([ruta, g]).toEqual([ruta, deSegmento.get(ruta)]);
    }
  });
});

describe('en todas las series con etiquetas', () => {
  const series = [...new Set(ETIQUETADAS.filter(({ carpeta }) => carpeta.startsWith('twitch-seq-')).map(({ carpeta }) => carpeta))];

  test('son las seis', () => {
    expect(series.sort()).toEqual(['twitch-seq-identidad-site-embed', 'twitch-seq-live-seq-cero', 'twitch-seq-midroll', 'twitch-seq-midroll-anunciado', 'twitch-seq-prefetch-anuncio', 'twitch-seq-preroll']);
  });

  test.each(series.map((carpeta) => [carpeta]))('%s: los anuncios no tienen g y el directo sí; dentro de una fuente, cada ruta tiene un solo g', (carpeta) => {
    const verdades = new Map(listasDe(carpeta).map(({ fixture, verdad }) => [fixture, verdad]));
    const recorridas = recorrer(listasDe(carpeta));
    for (const { fixture, result } of recorridas) {
      const esperado = verdades.get(fixture).entradas.map((entrada) => (esAnuncio(entrada) ? 'sin g' : 'con g'));
      const obtenido = [...result.segments, ...result.prefetch].map((g) => (g === null ? 'sin g' : 'con g'));
      expect([fixture, obtenido]).toEqual([fixture, esperado]);
    }
    const porRuta = gPorRuta(recorridas);
    for (const source of ['site', 'alt']) expect([...porRuta[source]].filter(([, valores]) => valores.size !== 1)).toEqual([]);
  });
});

describe('las reglas, una a una', () => {
  const cabecera = (mediaSequence, liveSequence) => ['#EXTM3U', '#EXT-X-TARGETDURATION:6', `#EXT-X-MEDIA-SEQUENCE:${mediaSequence}`, ...(liveSequence === undefined ? [] : [`#EXT-X-TWITCH-LIVE-SEQUENCE:${liveSequence}`])];
  const directo = (nombre) => ['#EXTINF:2.000,live', `https://video.example.invalid/v1/segment/${nombre}.ts`];
  const anuncio = (nombre) => ['#EXTINF:2.000,Amazon|1', `https://video.example.invalid/v1/segment/${nombre}.ts`];
  const prefetch = (nombre) => `#EXT-X-TWITCH-PREFETCH:https://video.example.invalid/v1/segment/${nombre}.ts`;
  const parse = (...trozos) => parseMediaPlaylist(trozos.flat().join('\n'));
  const gDe = (playlist, opciones = {}) => assignG(playlist, { source: 'site', isAd: porTitulo, ...opciones }).segments;

  test('site: la etiqueta cuenta los segmentos desde ella, también a través de una DISCONTINUITY; un anuncio corta la cuenta', () => {
    expect(gDe(parse(cabecera(7, 900), directo('a'), directo('b'), '#EXT-X-DISCONTINUITY', directo('c')))).toEqual([900, 901, 902]);
    expect(gDe(parse(cabecera(0, 900), directo('a'), anuncio('x'), directo('b'), '#EXT-X-TWITCH-LIVE-SEQUENCE:950', directo('c')))).toEqual([900, null, null, 950]);
  });

  test('site sin etiqueta ni memoria: no hay g', () => {
    const result = assignG(parse(cabecera(500), directo('a'), directo('b'), prefetch('c')), { source: 'site', isAd: porTitulo });
    expect([result.segments, result.prefetch]).toEqual([
      [null, null],
      [null],
    ]);
    expect(result.reasons.map((r) => [r.kind, r.index, r.code])).toEqual([
      ['segment', 0, 'no-g'],
      ['segment', 1, 'no-g'],
      ['prefetch', 0, 'no-g'],
    ]);
  });

  test('una alternativa con anuncio no se numera por su MEDIA-SEQUENCE, que es tan local como la de site', () => {
    expect(gDe(parse(cabecera(500), anuncio('x'), directo('a')), { source: 'alt' })).toEqual([null, null]);
    expect(gDe(parse(cabecera(500), anuncio('x'), '#EXT-X-TWITCH-LIVE-SEQUENCE:900', directo('a')), { source: 'alt' })).toEqual([null, 900]);
  });

  test('una alternativa sin MEDIA-SEQUENCE escrita no se numera por la que el parser pone por defecto', () => {
    expect(gDe(parse(['#EXTM3U'], directo('a')), { source: 'alt' })).toEqual([null]);
  });

  test('en la alternativa, una etiqueta de cabecera que no coincide con la MEDIA-SEQUENCE manda, y se dice', () => {
    const result = assignG(parse(cabecera(500, 700), directo('a'), directo('b')), { source: 'alt', isAd: porTitulo });
    expect(result.segments).toEqual([700, 701]);
    expect(result.reasons).toEqual([{ kind: 'segment', index: 0, code: 'header-tag-differs-from-media-sequence', value: 700 }]);
    // Y la MEDIA-SEQUENCE ya no numera nada: es local, y tras la etiqueta se aplican las reglas de site.
    expect(gDe(parse(cabecera(500, 700), directo('a'), '#EXT-X-TWITCH-LIVE-SEQUENCE:0', directo('b')), { source: 'alt' })).toEqual([700, null]);
  });

  test('regresión: una lista alternativa cuya etiqueta de cabecera no es su MEDIA-SEQUENCE (sesión que ya mostró anuncio) no se numera por la MEDIA-SEQUENCE', () => {
    // site-03 tras el colapso: MEDIA-SEQUENCE local 18, LIVE-SEQUENCE 29322. Como de una alternativa «sucia» (una popout que
    // trajo su propio pre-roll), su MEDIA-SEQUENCE es tan local como la de site.
    const site03 = lista('twitch-seq-identidad-site-embed', 'site-03.m3u8');
    const site04 = lista('twitch-seq-identidad-site-embed', 'site-04.m3u8');
    const p03 = parseMediaPlaylist(site03.texto);
    const p04 = parseMediaPlaylist(site04.texto);
    expect([p03.mediaSequence, p04.mediaSequence]).toEqual([18, 23]);
    const comoSite03 = assignG(p03, { source: 'site', ...predicadosDe(site03.verdad, p03), lastPublishedG: 29338 });
    const memory = createRouteMemory();
    const comoAlt03 = assignG(p03, { source: 'alt', ...predicadosDe(site03.verdad, p03), memory, lastPublishedG: 29338 });
    expect(comoAlt03.segments).not.toContain(18);
    expect(comoAlt03.segments).toEqual(comoSite03.segments);
    expect(comoAlt03.segments).toEqual(Array.from({ length: 15 }, (_, n) => 29322 + n));
    expect(comoAlt03.origins.segments).not.toContain('media-sequence');
    // Lo que la memoria aprende de ella no contradice la etiqueta válida de la lista siguiente.
    learnRoutes(memory, p03, comoAlt03);
    for (const lastPublishedG of [null, 29341]) {
      const comoAlt04 = assignG(p04, { source: 'alt', ...predicadosDe(site04.verdad, p04), memory, lastPublishedG });
      expect([lastPublishedG, comoAlt04.segments]).toEqual([lastPublishedG, Array.from({ length: 15 }, (_, n) => 29327 + n)]);
      expect([lastPublishedG, comoAlt04.reasons.filter((r) => r.code.startsWith('tag-'))]).toEqual([lastPublishedG, []]);
    }
  });

  describe('etiqueta inválida', () => {
    test('vale 0: no numera y corta la cuenta que venía de la anterior', () => {
      expect(gDe(parse(cabecera(0, 900), directo('a'), '#EXT-X-TWITCH-LIVE-SEQUENCE:0', directo('b'), directo('c')))).toEqual([900, null, null]);
    });

    test('es menor que el último g publicado menos la ventana', () => {
      const playlist = parse(cabecera(0, 984), directo('a'));
      expect(G_WINDOW).toBe(15);
      expect(gDe(parse(cabecera(0, 985), directo('a')), { lastPublishedG: 1000 })).toEqual([985]);
      const vieja = assignG(playlist, { source: 'site', isAd: porTitulo, lastPublishedG: 1000 });
      expect(vieja.segments).toEqual([null]);
      expect(vieja.reasons[0]).toEqual({ kind: 'segment', index: 0, code: 'tag-stale', value: 984 });
      // La ventana se puede fijar.
      expect(gDe(playlist, { lastPublishedG: 1000, window: 30 })).toEqual([984]);
      // Sin último g publicado no hay con qué comparar.
      expect(gDe(playlist)).toEqual([984]);
    });

    test('antigua es la etiqueta cuyo tramo entero queda fuera de la ventana, no la que solo empieza fuera', () => {
      // 17 de directo bajo la etiqueta 2000 numeran de 2000 a 2016: llegan a lo publicado, no son antiguos.
      const larga = [cabecera(40, 2000), ...Array.from({ length: 17 }, (_, n) => directo(`s${n}`))];
      const result = assignG(parse(...larga), { source: 'site', isAd: porTitulo, lastPublishedG: 2016 });
      expect(result.reasons).toEqual([]);
      expect(result.segments).toEqual(Array.from({ length: 17 }, (_, n) => 2000 + n));
      // Un tramo que acaba justo antes de la ventana sí es antiguo: 2000..2016 frente a 2032 − 15 = 2017.
      const vieja = assignG(parse(...larga), { source: 'site', isAd: porTitulo, lastPublishedG: 2032 });
      expect(vieja.segments).toEqual(Array(17).fill(null));
      expect(vieja.reasons[0]).toEqual({ kind: 'segment', index: 0, code: 'tag-stale', value: 2000 });
      expect(gDe(parse(...larga), { lastPublishedG: 2031 })).toEqual(Array.from({ length: 17 }, (_, n) => 2000 + n));
      // El tramo acaba en un anuncio: lo que viene detrás no lo alarga.
      const conAnuncio = parse(cabecera(40, 2000), directo('a'), anuncio('x'), directo('b'), directo('c'));
      expect(gDe(conAnuncio, { lastPublishedG: 2016 })).toEqual([null, null, null, null]);
    });

    test('regresión: con lo publicado de la alternativa 2 por delante, una lista real de site de 15 segmentos conserva su etiqueta', () => {
      const [embed] = recorrer([lista('twitch-seq-identidad-site-embed', 'embed-04.m3u8')]);
      // La alternativa ya publicó su PREFETCH k = 1: 2 por delante del último segmento de site-04.
      const lastPublishedG = embed.result.prefetch[1];
      const site = lista('twitch-seq-identidad-site-embed', 'site-04.m3u8');
      const playlist = parseMediaPlaylist(site.texto);
      expect(playlist.segments).toHaveLength(15);
      const result = assignG(playlist, { source: 'site', ...predicadosDe(site.verdad, playlist), lastPublishedG });
      expect(lastPublishedG - result.segments[14]).toBe(2);
      expect(result.segments).toEqual(Array.from({ length: 15 }, (_, n) => 29327 + n));
      expect(result.reasons).toEqual([]);
    });

    test('contradice la memoria ruta → g: manda la memoria', () => {
      const memory = createRouteMemory();
      const primera = parse(cabecera(0, 1000), directo('a'), directo('b'));
      learnRoutes(memory, primera, assignG(primera, { source: 'site', isAd: porTitulo, memory }));
      const result = assignG(parse(cabecera(1, 1005), directo('b'), directo('c')), { source: 'site', isAd: porTitulo, memory });
      expect([result.segments, result.origins.segments]).toEqual([
        [1001, 1002],
        ['memory', 'continuity'],
      ]);
      expect(result.reasons).toEqual([{ kind: 'segment', index: 0, code: 'tag-contradicts-memory', value: 1005 }]);
    });

    test('la cuenta desde una etiqueta válida que contradice la memoria: manda la memoria, y se dice', () => {
      const memory = createRouteMemory();
      const primera = parse(cabecera(0, 1000), directo('a'), directo('b'));
      learnRoutes(memory, primera, assignG(primera, { source: 'site', isAd: porTitulo, memory }));
      const result = assignG(parse(cabecera(1, 1001), directo('b'), directo('a')), { source: 'site', isAd: porTitulo, memory });
      expect(result.segments).toEqual([1001, 1000]);
      expect(result.reasons).toEqual([{ kind: 'segment', index: 1, code: 'count-contradicts-memory' }]);
    });

    test('ilegible: corta la cuenta como las demás', () => {
      for (const mala of ['#EXT-X-TWITCH-LIVE-SEQUENCE:xx', '#EXT-X-TWITCH-LIVE-SEQUENCE:', '#EXT-X-TWITCH-LIVE-SEQUENCE:-4', '#EXT-X-TWITCH-LIVE-SEQUENCE:1e3', '#EXT-X-TWITCH-LIVE-SEQUENCE:99999999999999999999']) {
        const result = assignG(parse(cabecera(0, 900), directo('a'), mala, directo('b')), { source: 'site', isAd: porTitulo });
        expect([mala, result.segments]).toEqual([mala, [900, null]]);
        expect([mala, result.reasons[0]]).toEqual([mala, { kind: 'segment', index: 1, code: 'tag-unreadable', value: null }]);
      }
      // Si detrás viene una que se entiende, numera esa.
      expect(gDe(parse(cabecera(0, 900), directo('a'), '#EXT-X-TWITCH-LIVE-SEQUENCE:xx', '#EXT-X-TWITCH-LIVE-SEQUENCE:950', directo('b')))).toEqual([900, 950]);
    });
  });

  describe('respaldos, por orden', () => {
    test('1: la memoria ruta → g de la misma fuente; 2: la continuidad, sin DISCONTINUITY ni anuncio entre medias', () => {
      const memory = createRouteMemory();
      const primera = parse(cabecera(0, 1000), directo('a'), directo('b'));
      learnRoutes(memory, primera, assignG(primera, { source: 'site', isAd: porTitulo, memory }));
      const result = assignG(parse(cabecera(1), directo('b'), directo('c'), directo('d'), '#EXT-X-DISCONTINUITY', directo('e'), directo('f')), { source: 'site', isAd: porTitulo, memory });
      expect([result.segments, result.origins.segments]).toEqual([
        [1001, 1002, 1003, null, null],
        ['memory', 'continuity', 'continuity', null, null],
      ]);
      const conAnuncio = assignG(parse(cabecera(1), directo('b'), anuncio('x'), directo('c')), { source: 'site', isAd: porTitulo, memory });
      expect(conAnuncio.segments).toEqual([1001, null, null]);
    });

    test('la continuidad también da g a las PREFETCH', () => {
      const memory = createRouteMemory();
      const primera = parse(cabecera(0, 1000), directo('a'));
      learnRoutes(memory, primera, assignG(primera, { source: 'site', isAd: porTitulo, memory }));
      const result = assignG(parse(cabecera(1), directo('a'), directo('b'), prefetch('c'), prefetch('d')), { source: 'site', isAd: porTitulo, memory });
      expect([result.segments, result.prefetch]).toEqual([
        [1000, 1001],
        [1002, 1003],
      ]);
    });

    test('sin memoria ni etiqueta, ni la continuidad arranca: no tiene g', () => {
      expect(gDe(parse(cabecera(40), directo('a'), directo('b')), { memory: createRouteMemory() })).toEqual([null, null]);
    });

    test('learnRoutes solo aprende lo que tiene g: ni anuncios ni directo sin g', () => {
      const memory = createRouteMemory();
      const playlist = parse(cabecera(0, 1000), directo('a'), anuncio('x'), directo('b'), prefetch('c'));
      learnRoutes(memory, playlist, assignG(playlist, { source: 'site', isAd: porTitulo, memory }));
      expect(memory.size).toBe(1);
      expect(memory.get('https://video.example.invalid/v1/segment/a.ts')).toBe(1000);
      expect(memory.get('https://video.example.invalid/v1/segment/x.ts')).toBeNull();
    });
  });

  describe('la memoria ruta → g, acotada', () => {
    test('256 entradas por defecto; al llenarse se descarta la más antigua', () => {
      expect(ROUTE_MEMORY_CAPACITY).toBe(256);
      const memory = createRouteMemory();
      for (let n = 0; n < 300; n += 1) memory.remember(`r${n}`, 1000 + n);
      expect(memory.size).toBe(256);
      expect(memory.get('r0')).toBeNull();
      expect(memory.get('r43')).toBeNull();
      expect(memory.get('r44')).toBe(1044);
      expect(memory.get('r299')).toBe(1299);
    });

    test('lo que ya sabe de una ruta no se pisa, y lo que no es una ruta o un g no entra', () => {
      const memory = createRouteMemory({ capacity: 2 });
      expect(memory.remember('a', 5)).toBe(true);
      expect(memory.remember('a', 6)).toBe(false);
      expect(memory.get('a')).toBe(5);
      for (const [ruta, g] of [
        ['', 1],
        [7, 1],
        ['b', -1],
        ['b', 1.5],
        ['b', Number.MAX_SAFE_INTEGER + 1],
        ['b', '3'],
        ['x'.repeat(4097), 1],
      ]) {
        expect(memory.remember(ruta, g)).toBe(false);
      }
      expect(memory.size).toBe(1);
      memory.remember('b', 1);
      memory.remember('c', 2);
      expect([memory.get('a'), memory.get('b'), memory.get('c')]).toEqual([null, 1, 2]);
      memory.clear();
      expect(memory.size).toBe(0);
    });

    test('la capacidad se valida', () => {
      for (const capacity of [0, -1, 1.5, 100000, '256']) expect(() => createRouteMemory({ capacity })).toThrow(RangeError);
    });

    test('la memoria es de quien llama: assignG la lee y no la cambia', () => {
      const memory = createRouteMemory();
      assignG(parse(cabecera(0, 1000), directo('a')), { source: 'site', isAd: porTitulo, memory });
      expect(memory.size).toBe(0);
    });
  });

  test('nunca se usa el PDT: quitar todos los PROGRAM-DATE-TIME no cambia ningún g', () => {
    for (const { texto, verdad, archivo } of listasDe('twitch-seq-identidad-site-embed')) {
      const conPdt = parseMediaPlaylist(texto);
      const sinPdt = parseMediaPlaylist(texto.replace(/^#EXT-X-PROGRAM-DATE-TIME:.*\r?\n/gm, ''));
      const opciones = { source: fuenteDe(archivo) };
      expect(assignG(sinPdt, { ...opciones, ...predicadosDe(verdad, sinPdt) }).segments).toEqual(assignG(conPdt, { ...opciones, ...predicadosDe(verdad, conPdt) }).segments);
    }
  });

  test('fallo seguro: si el predicado de anuncio lanza, la entrada se trata como anuncio (sin g)', () => {
    const result = assignG(parse(cabecera(0, 900), directo('a'), directo('b'), prefetch('c')), {
      source: 'site',
      isAd: (_seg, i) => {
        if (i === 1) throw new Error('detector roto');
        return false;
      },
      isAdPrefetch: () => {
        throw new Error('detector roto');
      },
    });
    expect([result.segments, result.prefetch]).toEqual([[900, null], [null]]);
  });

  test('una lista vacía o sin segmentos no lanza', () => {
    const vacia = { segments: [], prefetch: [], origins: { segments: [], prefetch: [] }, reasons: [] };
    expect(assignG(parseMediaPlaylist('#EXTM3U'), { source: 'site', isAd: porTitulo })).toEqual(vacia);
    expect(assignG(parseMediaPlaylist(''), { source: 'alt', isAd: porTitulo })).toEqual(vacia);
  });

  test('una etiqueta de cabecera en una lista sin segmentos numera la primera PREFETCH', () => {
    // El parser deja en la cabecera lo que va antes de la primera etiqueta de segmento; con un PDT delante, la PREFETCH queda en la cola.
    const playlist = parse(cabecera(0, 300), '#EXT-X-PROGRAM-DATE-TIME:2026-10-04T21:23:44.821Z', prefetch('p0'), prefetch('p1'));
    expect(playlist.prefetch).toHaveLength(2);
    expect(assignG(playlist, { source: 'site', isAd: porTitulo }).prefetch).toEqual([300, 301]);
  });

  test('uso indebido: lanza TypeError o RangeError', () => {
    const playlist = parse(cabecera(0, 900), directo('a'));
    expect(() => assignG(null, { source: 'site', isAd: porTitulo })).toThrow(TypeError);
    expect(() => assignG({ segments: [] }, { source: 'site', isAd: porTitulo })).toThrow(TypeError);
    expect(() => assignG(playlist, { source: 'embed', isAd: porTitulo })).toThrow(TypeError);
    expect(() => assignG(playlist, { source: 'site' })).toThrow(TypeError);
    expect(() => assignG(playlist)).toThrow(TypeError);
    expect(() => assignG(playlist, { source: 'site', isAd: porTitulo, isAdPrefetch: 'no' })).toThrow(TypeError);
    expect(() => assignG(playlist, { source: 'site', isAd: porTitulo, memory: new Map() })).toThrow(TypeError);
    expect(() => assignG(playlist, { source: 'site', isAd: porTitulo, lastPublishedG: -1 })).toThrow(RangeError);
    expect(() => assignG(playlist, { source: 'site', isAd: porTitulo, window: 1.5 })).toThrow(RangeError);
    expect(() => learnRoutes(new Map(), playlist, assignG(playlist, { source: 'site', isAd: porTitulo }))).toThrow(TypeError);
  });
});
