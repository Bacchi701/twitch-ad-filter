# Etiquetas de verdad por fixture

Dicen, entrada por entrada (segmentos y `PREFETCH`), qué es anuncio y qué es contenido en cada lista HLS de `tests/fixtures/`. Son **datos, no código**: se prepararon aparte, con un lector propio y antes de que existieran el clasificador y el verificador del evaluador, para que sus pruebas no se limiten a confirmarse a sí mismas. Nada de aquí sale de `src/core/`.

Hechas el 11 de octubre de 2026 sobre la rama `fase3/base` (`33877bf`): 130 listas (125 de medios y 5 maestras), 2216 entradas; 956 de anuncio, 1253 de contenido y 7 dudosas.

## Archivos

| Archivo | Qué trae |
|---|---|
| `indice.json` | Una fila por lista (recuentos y en qué archivo están sus etiquetas), los totales, el catálogo de casos dudosos y la lista de entradas dudosas, cada una con su `resolucion` |
| `sueltas.json` | Las 14 listas sueltas de `tests/fixtures/` |
| `twitch-seq-*.json` y `twitch-replay-preroll-frio.json` | Un archivo por carpeta, con todas sus listas |

Todos tienen la forma `{ esquema, descripcion, carpeta, listas: { "<archivo>.m3u8": { … } } }`.

## Campos de una lista

- `tipo`: `medios` o `maestra`. Una maestra no tiene entradas; lleva `fuente` y `variantes`.
- `huella`: SHA-256 del cuerpo HLS, es decir, del archivo sin las líneas de cabecera que empiezan por `# ` y con finales de línea LF. Si deja de coincidir, el fixture cambió y sus etiquetas ya no valen.
- `fuente`: el `playerType` con que se pidió (`site`, `embed`, `popout`). `null` si no consta.
- `variante` y `varianteSegun`: la `STABLE-VARIANT-ID` (`1080p60`, `720p60`, `360p30`) y de dónde sale (`cabecera`, `nombre de archivo` o `captura cruda`). `null` si no consta.
- `contenedor`: `ts` o `fmp4` (hay `EXT-X-MAP`).
- `mediaSequence`: la `EXT-X-MEDIA-SEQUENCE` del fixture.
- `mismaCapturaQue`: otros fixtures que salen de la misma lista capturada (solo si los hay).
- `recuento`: `entradas`, `segmentos` y `prefetch`; `anuncio`, `contenido` y `dudosas` cuentan las etiquetas tal cual; `resuelto` repite el recuento con cada dudosa leída como se propone (`anuncio`, `contenido`, `segmentosDeAnuncio`, `prefetchDeAnuncio`).
- `forma`: la lista de un vistazo, ya resuelta. `A` y `C` son segmentos de anuncio y de contenido; `a` y `c`, `PREFETCH`. Por ejemplo, `A×16 C×12 c×2`.
- `dudosas`: índices de las entradas dudosas.
- `pausas`: los bloques contiguos de entradas de anuncio, ya resueltas. De cada uno:
  - `desde` y `hasta`: índices de entrada, los dos incluidos; `segmentos` y `prefetch`: cuántas entradas de cada tipo;
  - `inicio`: PDT del primer segmento de anuncio; `fin`: PDT más duración del último; `duracionS`: suma de sus `EXTINF`;
  - `empiezaEnLaLista`: la primera entrada del bloque coincide con el `START-DATE` del pod 0 (si es `false`, la pausa empezó antes de la ventana);
  - `acabaEnLaLista`: hay contenido después del bloque (si es `false`, la pausa sigue o no se ve su final);
  - `anunciada`: el bloque no tiene ningún segmento, solo `PREFETCH`; entonces `inicio` y `fin` son `null` y el inicio declarado está en `pods`;
  - `huecoPrevioS`: segundos de contenido desde el bloque anterior; `grupo30s`: número de pausa tras unir los bloques separados por menos de 30 s;
  - `pods`: un elemento por DATERANGE `twitch-stitched-ad` con entradas en el bloque: `tipo` (`PREROLL` o `MIDROLL`), `posicion`, `longitud`, `inicio` y `fin` declarados (`START-DATE` y `START-DATE + DURATION`), `duracionS` declarada, `desde`, `hasta`, `segmentos` y `prefetch`.
- `pausasUnidas30s`: cuántas pausas quedan con la regla del plan (el anuncio que vuelve antes de 30 s es la misma pausa).
- `mapas`: cada `EXT-X-MAP`, con `clave`, `antesDe` (la primera entrada que lo usa), `etiqueta` y sus dos señales.
- `externo`: lo que dicen de esa lista los informes, el plan y su propia cabecera: `cita` (archivo:línea en `33877bf`), `dice` y `cumple`.
- `notas`: avisos en prosa.
- `entradas`: una por línea.

## Campos de una entrada

- `i`: posición entre los segmentos y las `PREFETCH` de la lista, en orden de aparición y desde 0. Es el identificador.
- `tipo`: `segmento` o `prefetch`.
- `clave`: último tramo de la ruta de la URI saneada, sin consulta. Puede repetirse dentro de una lista (la misma creatividad en varios pods), así que se usa junto con `i`, como comprobación.
- `seq`: `MEDIA-SEQUENCE` más el número de segmento; `null` en las `PREFETCH`.
- `etiqueta`: `anuncio`, `contenido` o `dudosa`.
- `propuesta`, `caso` y `nota`: solo en las dudosas. La lectura que se propone, el caso del catálogo de `indice.json` y los números concretos.
- `senales`: lo que dijo cada señal, `A` (anuncio) o `C` (contenido). Las que no dicen nada de esa entrada no aparecen.

## Señales

| Señal | Sale de | Qué mira |
|---|---|---|
| `titulo` | la lista | El título del `#EXTINF`: `live` es contenido y cualquier otro (`Amazon\|…`), anuncio. Solo los segmentos lo tienen |
| `tituloPrevio` | la lista | En una `PREFETCH`, el título del último `#EXTINF` anterior. Es la lectura «por títulos»: una `PREFETCH` no tiene título propio |
| `fuente` | la lista | El DATERANGE `twitch-stream-source`. Para un segmento, la declaración vigente en su PDT; para una `PREFETCH`, la última escrita antes de ella. `live` es contenido |
| `intervalo` | la lista | El DATERANGE `twitch-stitched-ad`: anuncio si el inicio de la entrada cae en `[START-DATE, START-DATE + DURATION)`. Lectura literal, al milisegundo. En una `PREFETCH` el inicio es estimado: fin del último segmento más k veces su duración |
| `serie` | las demás listas de la carpeta | Dos lecturas, las dos sobre otras listas. En una `PREFETCH`, el título con que la misma clave llega como segmento en otra lista. Y en las entradas de las listas **site** (segmentos y `PREFETCH`) de las tres series que comparten nombres entre fuentes (`identidad-site-embed`, `live-seq-cero` y `prefetch-anuncio`), contenido si la clave aparece en una lista embed de la carpeta. Las entradas de las listas embed solo la llevan por la primera lectura (14 `PREFETCH` en esas tres series): la segunda solo diría de ellas que su clave está en una lista embed, que es la suya |
| `uri` | la lista (solo el replay) | El nombre saneado, `-adNNNN` o `-tNNNN`. El saneador lo sacó del título: en un segmento no es independiente de `titulo`; en una `PREFETCH` dice cómo llegó ese segmento en la sesión capturada |
| `cabecera` | la cabecera del fixture | La nota «títulos D A×16 D L×13» que dejó el analista al sanear. Repite los títulos de la captura: delata un fixture alterado, pero no es independiente de `titulo` |
| `crudo` | `eval/raw/` (externa) | La reutilización de la ruta real del segmento. Anuncio si la misma ruta aparece como segmento en instantes separados más de 30 s en el mismo canal: un segmento de directo existe en un solo instante y una creatividad se repite. Contenido si aparece en alguna lista pedida como embed. No mira títulos ni DATERANGE |
| `crudoSerie` | `eval/raw/` (externa) | La lectura de `serie` hecha en la captura cruda, para el fixture suelto que no tiene lista siguiente en `tests/fixtures/` (`twitch-media-midroll-announce-prefetch-fmp4.m3u8`): el título con que la ruta real de una `PREFETCH` llega como segmento en las listas site siguientes de su misma sesión. Se miró en sus tres `PREFETCH` y dice algo de dos: la ruta de la de directo (entrada 14) no vuelve a aparecer como segmento (el instante que anuncia llega como segmento `live`, con otra ruta) |

## Cómo se decide

1. Toda entrada tiene al menos dos señales directas (`titulo`, `fuente`, `intervalo` y `serie`); 1915 de las 2216 tienen además la externa `crudo` y dos, la externa `crudoSerie`.
2. Si todas las señales disponibles coinciden, esa es la etiqueta.
3. Si alguna discrepa, la entrada es `dudosa`. No se vota ni se resuelve en silencio: tiene que encajar en un caso descrito, con una sola señal en desacuerdo, y lleva la lectura que se propone y por qué.
4. Aparte, `externo` compara cada lista con lo que dicen de su captura los informes de las Fases 1, 1b y 2 y el plan: 367 comprobaciones, todas se cumplen.

## Casos dudosos (7 entradas)

| Fixture | Entrada | Caso | En desacuerdo | Propuesta |
|---|---|---|---|---|
| `twitch-media-preroll-to-live-ts.m3u8` | 8 (segmento) | `borde-1ms` | `intervalo` dice anuncio | contenido |
| `twitch-media-midroll-announce-prefetch-fmp4.m3u8` | 15 y 16 (`PREFETCH`) | `prefetch-de-anuncio-anunciado` | `tituloPrevio` dice contenido | anuncio |
| `twitch-seq-midroll-anunciado/site-036.m3u8` | 9 (`PREFETCH`) | `prefetch-de-anuncio-anunciado` | `tituloPrevio` dice contenido | anuncio |
| `twitch-seq-prefetch-anuncio/site-01.m3u8` | 9 (`PREFETCH`) | `prefetch-de-anuncio-anunciado` | `tituloPrevio` dice contenido | anuncio |
| `twitch-seq-preroll/site-003.m3u8` | 16 y 17 (`PREFETCH`) | `prefetch-de-regreso-al-directo` | `tituloPrevio` dice anuncio | contenido |

- **`borde-1ms`.** El primer segmento `live` tras el pre-roll empieza 1 ms antes del fin que declara el stitched-ad, porque `DURATION` (15.250) está redondeada y su ID lleva 15249999993 ns. Título y fuente dicen contenido y el solape es de 1 ms sobre 2000. Es el «9 marcados frente a 8 reales» de la Fase 1b: la lista tiene 8 segmentos de anuncio.
- **`prefetch-de-anuncio-anunciado`.** Los dos mid-rolls anunciados. Todos los `EXTINF` son `live`, pero tras el último segmento vienen el stitched-ad con `START-DATE` futura, el `stream-source` de anuncio, el cuartil, la `DISCONTINUITY` (y en fMP4 el `EXT-X-MAP` del anuncio) y una o dos `PREFETCH` que ya son del anuncio. Quien clasifica por títulos ve una lista limpia. En la serie TS, esa `PREFETCH` llega como primer segmento `Amazon` en la lista siguiente. El fixture fMP4 no tiene lista siguiente en `tests/fixtures/`, pero su captura cruda sí: las rutas de sus dos `PREFETCH` de anuncio llegan como segmentos `Amazon` en las 51 listas site siguientes de la misma sesión (`crudoSerie`). Ahí hablan `fuente`, `intervalo`, `crudoSerie` y los informes.
- **`prefetch-de-regreso-al-directo`.** El caso inverso: tras el último segmento de anuncio vienen `stream-source=live`, `DISCONTINUITY`, `LIVE-SEQUENCE` y dos `PREFETCH` que ya son del directo.

**Resolución (11 de octubre de 2026).** Se dan por confirmadas las siete propuestas. La verificación independiente de estas etiquetas llegó a la misma lectura con otro método (la posición de la entrada entre discontinuidades, la aritmética de los pods y la longitud de la ruta cruda) y las siete coinciden con el diseño (`PREFETCH` según su posición y regla del punto medio). `indice.json` lo deja escrito en cada una, en el campo `resolucion`: `estado` (`confirmada`), `fecha` y `porque`, con los datos concretos de esa entrada. Los campos `etiqueta` y `propuesta` no cambian: las siete siguen marcadas como `dudosa`, para que una prueba pueda tratarlas aparte, y se leen como antes, con `propuesta ?? etiqueta`.

Qué más conviene saber:

- `twitch-seq-prefetch-anuncio/` (5 listas) y cinco de las ocho de `twitch-seq-midroll-anunciado/` son la misma captura saneada dos veces, como dice `mismaCapturaQue`. Los mid-rolls anunciados distintos son dos: ese, en TS, y el fMP4 suelto.
- `twitch-seq-live-seq-cero/site-01.m3u8` tiene dos bloques de anuncio separados por 24 s de directo: dos entradas en `pausas` y una sola pausa con la regla de los 30 s.
- Hay 64 pausas en 63 listas y todas empiezan dentro de la lista: ningún fixture trae una ventana que arranque a mitad de pausa. De las 21 que también acaban dentro, 20 acaban justo en el fin declarado y una, 1 ms antes: la del `borde-1ms`.
- No consta la variante de `twitch-media-preroll-to-live-ts.m3u8` ni de los dos `twitch-media-midroll-pod2-*`, y de `twitch-preroll-real.m3u8` no constan ni la fuente ni la variante.

## Comprobaciones hechas

- **Recuentos:** segmentos, `PREFETCH` y títulos distintos de `live` de las 130 listas, contados aparte con `grep`: coinciden.
- **Emparejamiento con la captura cruda:** por firma (PDT, duraciones y número de `PREFETCH`), sin mirar títulos. Coincide con los planes de saneado (83 listas), con la regla con que se generó el replay (30) y con la tabla de capturas de origen del informe de la Fase 1.
- **Control de `crudo`:** sobre las 8250 listas de medios crudas (16410 rutas distintas, de segmento o de `PREFETCH`), ninguna de las 207 rutas que se repiten en instantes separados aparece nunca con título `live`, y ninguna de las 9743 vistas en listas embed aparece nunca con título de anuncio ni se repite. La señal es precisa, pero no completa: cubre 207 de las 570 rutas con título de anuncio. Ninguna ruta aparece en dos canales. Entran las listas de medios de cinco carpetas de `eval/raw/`: `20260820-preroll` (1), `20261004-154446-red` (172), `20261004-181051-navegador` (2150), `20261004-181234-midroll` (5918) y `20261004-192907-caracterizacion` (9). No entran sus listas maestras (441), sus subcarpetas `tap`, `backup`, `backup-old`, `repro-old` y `salidas` (145 listas, que no añaden ninguna ruta) ni el resto de `eval/raw/`. Recontado el 11 de octubre con otro lector y ese filtro: salen las mismas cifras.
- **Revisión a mano:** las 7 dudosas y una muestra con semilla de 48 entradas (12 `PREFETCH`, 12 segmentos de anuncio, 12 de contenido y 12 bordes de racha), leídas en el fixture: sin diferencias.

## Límites

- Son datos congelados. Los scripts con que se derivaron no están en el repositorio: si un fixture cambia, `huella` deja de coincidir y hay que rehacer sus etiquetas con un método igual de independiente, nunca con el clasificador que se quiere probar.
- Tras la verificación independiente se retocaron a mano cuatro cosas que aquellos scripts no generan: la señal `crudoSerie` (2 entradas), la señal `serie` (quitada de 132 entradas de listas embed), una cita de `externo` y el campo `resolucion` de las siete dudosas. Ninguna cambia una etiqueta, una propuesta ni una huella.
- La hora de una `PREFETCH` es una estimación; en la `PREFETCH` de regreso al directo, además, se estima con la duración del último segmento de anuncio.
- `crudo` no dice nada de 301 entradas: las de capturas con una sola sesión, las creatividades vistas una sola vez y los segmentos de directo de site cuya ruta no coincide con la de embed. Ahí la etiqueta descansa en las señales de la lista y en los informes.
- No traen la identidad *g* ni invariantes.

## Uso en una prueba

```js
import { readFileSync } from 'node:fs';

const { listas } = JSON.parse(readFileSync(new URL('../../fixtures/etiquetas/twitch-seq-preroll.json', import.meta.url), 'utf8'));
// Una dudosa se compara con su propuesta, o se deja fuera; nunca se da por anuncio o por contenido sin decirlo.
const verdad = listas['site-004.m3u8'].entradas.map((e) => e.propuesta ?? e.etiqueta);
```
