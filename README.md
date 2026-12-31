# Twitch HLS Ad Filter

Extensión Manifest V3 (Chrome y Firefox) que elimina pre-rolls y mid-rolls de los
directos de Twitch interceptando las listas de reproducción HLS dentro del propio
Web Worker del reproductor, y empalmando la señal sin anuncios en su lugar.

Sin `eval`, sin código remoto, sin `webRequest`, sin `<all_urls>`. Dos permisos
y dos dominios.

---

## 1. Cómo funciona

Twitch **no** sirve los anuncios como recursos separados que se puedan bloquear
por URL: los cose (*server-side ad stitching*) dentro del mismo manifiesto HLS
del directo, señalizándolos con `#EXT-X-DATERANGE:CLASS="twitch-stitched-ad"`.
Por eso los bloqueadores por lista de dominios no funcionan, y por eso limitarse
a borrar los segmentos provoca el error de reproducción y la pantalla morada.

La estrategia aquí es distinta: **sustituir**, no borrar.

```
                     ┌────────────────────────── hilo principal (MAIN world) ──┐
  document_start ──> │ injector.js                                             │
                     │  · envuelve window.Worker                               │
                     │  · lee el blob del worker HLS de Twitch                 │
                     │  · antepone el payload y crea un blob nuevo             │
                     │  · observa fetch/XHR: capta Client-ID y lista maestra   │
                     └───────────────┬─────────────────────────────────────────┘
                                     │ new Worker(blob con payload + código original)
                                     v
   ┌─────────────────────────── Web Worker del reproductor ───────────────────┐
   │  payload.js  (se ejecuta ANTES que el código de Twitch)                  │
   │                                                                          │
   │   self.fetch = patched ──> ¿es una lista de medios (video-weaver)?       │
   │                              │                                            │
   │                              ├── no ──> fetch nativo, sin tocar nada      │
   │                              │                                            │
   │                              └── sí ──> parseMediaPlaylist   (~0,3 ms)    │
   │                                         markAdSegments       (~0,2 ms)    │
   │                                         ┌── sin anuncio ──> passthrough   │
   │                                         ├── con anuncio + caché caliente  │
   │                                         │        └──> spliceBackup        │
   │                                         └── con anuncio + caché fría      │
   │                                                  └──> stripAds / hold     │
   │                                                                           │
   │   backup-source: prefetch en segundo plano cada 1,8 s                     │
   │     GQL PlaybackAccessToken (playerType alternativo)                      │
   │       -> usher (lista maestra limpia)                                     │
   │         -> video-weaver (lista de medios limpia)  --> caché con TTL       │
   └──────────────────────────────────────────────────────────────────────────┘
                                     │ métricas (postMessage, agregadas cada 5 s)
                                     v
              bridge.js (ISOLATED) ──> service-worker.js ──> chrome.storage
```

### Las tres decisiones que sostienen el diseño

**1. Interceptar dentro del worker, no con `declarativeNetRequest`.**
MV3 no permite reescribir cuerpos de respuesta con DNR, y `webRequestBlocking`
ya no existe. El worker, en cambio, ve las peticiones ya resueltas y puede
devolver un `Response` sintético con coste cero de IPC. Además todo el trabajo
ocurre **fuera del hilo principal**: el reproductor nunca se bloquea. DNR se usa
solo para lo que sí es un recurso separado (SDKs de anuncios de terceros), en
`src/rules/ads.json`.

**2. Prefetch, no *fetch* bajo demanda.**
Obtener la señal limpia cuesta tres viajes de red (GQL → usher → weaver).
Hacerlo en el momento de detectar el anuncio serían cientos de milisegundos con
el buffer vaciándose. En su lugar, en cuanto se identifica la variante que está
viendo el usuario se empieza a calentar la caché en segundo plano. Cuando
aparece el marcador de anuncio, el camino crítico es una lectura de `Map`:
**p95 medido de 1,2 ms**, frente al presupuesto de 50 ms.

**3. Reescribir siempre, incluso sin anuncios.**
Todas las respuestas pasan por el serializador con una numeración
`MEDIA-SEQUENCE` propia y estrictamente monótona. Así, al conmutar entre la
señal con anuncios y la limpia, el reproductor ve una lista continua —no un
salto ni un retroceso— y no dispara el error que produce la pantalla morada. La
cabecera del origen se conserva íntegra, y con ella `TARGETDURATION` y la
variante en curso: **el bitrate no se renegocia**.

### Máquina de estados por canal

| Estado | Cuándo | Qué entrega |
|---|---|---|
| `passthrough` | Sin marcadores de anuncio | La lista original, renumerada |
| `backup` | Anuncio detectado y señal limpia en caché | Los segmentos de la señal limpia, misma variante |
| `strip` | Anuncio detectado, caché aún fría | La lista sin los segmentos de anuncio |
| `strip` (*hold*) | Toda la ventana es publicidad y no hay caché | La última ventana buena, reemitida sin cambios |
| *fail open* | Todo es publicidad, sin caché y sin ventana anterior | El original sin tocar: se ve el anuncio, pero el directo carga |

El estado `hold` es la garantía dura: **bajo ninguna circunstancia se entrega un
segmento de anuncio al reproductor**. En HLS, reemitir una lista idéntica
significa exactamente «aún no hay contenido nuevo», y el reproductor reintenta
sin error ni descarga extra. Dura como mucho un ciclo (~2 s) mientras el
prefetch se calienta.

---

## 2. Estructura del proyecto

```
src/
  manifest.chrome.json        MV3 para Chromium (service_worker)
  manifest.firefox.json       MV3 para Gecko 128+ (background.scripts)
  core/                       Lógica pura, compartida y testeable
    constants.js              Endpoints, TTLs, límites de memoria
    twitch-urls.js            Reconocimiento de URLs (la parte más volátil)
    m3u8.js                   Parser/serializador HLS de una sola pasada
    ad-detect.js              DATERANGE, CUE-OUT/IN y heurística de URI
    splicer.js                Empalme y numeración monótona
    backup-source.js          GQL + usher + selección de variante + cachés
    logger.js                 Coste cero en producción (eliminado por terser)
  worker/payload.js           Hook de fetch dentro del worker de Twitch
  content/injector.js         MAIN world: envuelve Worker, observa la red
  content/bridge.js           ISOLATED world: frontera de confianza
  background/service-worker.js  Estado, DNR, badge (sin timers ni polling)
  rules/ads.json              DNR: SDKs de anuncios de terceros (activo)
  rules/telemetry.json        DNR: telemetría (opcional, desactivado)
  ui/                         Popup

tests/
  fixtures/playlists.js       Generadores de manifiestos con forma real
  unit/                       Jest, más de 2300 pruebas, sin navegador
  e2e/mock-twitch-server.mjs  Servidor que replica la mecánica de Twitch
  e2e/adblock.e2e.test.js     Puppeteer, 12 pruebas funcionales
  security/audit.mjs          Auditoría estática + npm audit
  perf/profile.mjs            Perfilado de heap y event loop

scripts/
  make-icons.mjs              Genera los PNG sin dependencias
  package.mjs                 Genera los ZIP de distribución
  live-check.mjs              Diagnóstico contra twitch.tv real (§4.4)

rollup.config.mjs             Build en dos fases (ver abajo)
```

### El build en dos fases

El payload que se inyecta en el worker de Twitch tiene que viajar como una
**cadena literal** dentro del bundle del inyector. Rollup lo resuelve así:

1. `src/worker/payload.js` → `build/payload.js` (IIFE minificado, autocontenido).
2. El inyector importa `virtual:payload-source`, un módulo virtual que devuelve
   el texto de ese artefacto ya compilado.

Esto evita las tres alternativas malas: `eval` (prohibido por la CSP de MV3),
`web_accessible_resources` (amplía la superficie de ataque y expone el código a
cualquier página) y la descarga remota (prohibida en MV3).

---

## 3. Instalación

```bash
npm install
npm run build
```

Genera `dist/chrome/` y `dist/firefox/`.

**Chrome / Edge / Brave**
1. `chrome://extensions` → activar *Modo desarrollador*.
2. *Cargar descomprimida* → seleccionar `dist/chrome`.

**Firefox** (128 o superior, por `world: "MAIN"`)
1. `about:debugging#/runtime/this-firefox`.
2. *Cargar complemento temporal* → seleccionar `dist/firefox/manifest.json`.

Para generar los ZIP de las tiendas:

```bash
npm run package
```

---

## 4. Suite de pruebas

```bash
npm run test:all
```

Ejecuta, en orden: lint → unitarias → seguridad → e2e → rendimiento. También se
pueden lanzar por separado. El diagnóstico contra twitch.tv real (§4.4) queda
fuera de `test:all` a propósito: no es determinista y depende de un tercero.

### 4.1 Funcionales

```bash
npm run test:unit
```

Más de 2300 pruebas Jest, sin navegador (alrededor de un minuto). Cubren el
reconocimiento de URLs (con capturas reales de producción, §4.4), el parser
(CRLF, atributos con comas entrecomilladas, etiquetas propietarias de Twitch),
la detección de anuncios (DATERANGE, CUE-OUT sin PDT, pre-rolls, falsos
positivos), el empalme (monotonía de secuencia a lo largo de un ciclo completo
con anuncio, discontinuidad exactamente una vez, no reemisión de segmentos ya
entregados) y la fuente alternativa (TTLs, deduplicación de peticiones
concurrentes, invalidación ante 403, selección de variante).

```bash
npm run test:e2e
```

12 pruebas Puppeteer con la extensión cargada en un Chrome real (~180 s). No se
prueba contra twitch.tv: un test contra producción no es determinista —los
anuncios dependen de la cuenta, la región y la hora—, es lento y depende de
terceros. En su lugar, `tests/e2e/mock-twitch-server.mjs` levanta un servidor
que emite manifiestos con la forma exacta de Twitch, con un ciclo publicitario
controlado, y una página que crea un Worker desde un blob igual que hace el
reproductor real. Es el mismo camino de código que la extensión intercepta en
producción.

Qué verifica:

| Prueba | Aserción |
|---|---|
| Filtrado | Ni un segmento de anuncio en 18+ listas a lo largo de dos bloques |
| Control negativo | El servidor **sí** insertaba anuncios (el escenario no es trivial) |
| Continuidad | `MEDIA-SEQUENCE` nunca retrocede |
| Continuidad | Ninguna lista malformada; como mucho una vacía (arranque en frío) |
| Continuidad | Cero errores en el worker y cero `pageerror` |
| Bitrate | La señal limpia se pide **solo** en la variante que se está viendo |
| Bitrate | `TARGETDURATION` y las etiquetas de Twitch se preservan |
| Bitrate | Se pide token con `playerType` alternativo, nunca `site` |
| Interruptor | Desactivar deja pasar los anuncios; reactivar vuelve a filtrarlos |
| Regresión | Un worker creado tras resolverse la maestra sigue filtrando y usa la señal limpia |
| Regresión | Nunca entrega una lista sin segmentos, ni sin señal limpia disponible |
| Regresión | Con señal limpia, el pre-roll en frío se sustituye sin anuncios |

La última es a la vez control positivo: confirma que las aserciones miden el
efecto de la extensión y no una propiedad del escenario.

Para depurar visualmente: `HEADFUL=1 npm run test:e2e`.

### 4.2 Seguridad

```bash
npm run test:security
```

Auditoría estática sobre el código fuente **y** el artefacto compilado. Falla
con código 1 ante cualquier hallazgo de severidad alta. Informe en
`reports/security-audit.json`.

| Bloque | Comprobaciones |
|---|---|
| Ejecución dinámica | `eval`, `new Function`, `setTimeout`/`setInterval` con cadena, `importScripts` remoto |
| XSS | `innerHTML`/`outerHTML`, `insertAdjacentHTML`, `document.write`, `srcdoc` |
| Datos del usuario | `document.cookie`, `credentials: 'include'`, lectura de `localStorage` |
| Canales | `postMessage` con destino `*`; listeners de `message` sin validar `origin` y `source` |
| Manifiesto | Permisos contra lista blanca, permisos de host amplios, localhost en builds de distribución |
| CSP | `script-src 'self'`, ausencia de `unsafe-*`, `object-src`, `base-uri` |
| Superficie | `web_accessible_resources`, `externally_connectable`, recursos remotos |
| Secretos | Claves API, Bearer, tokens OAuth, claves AWS |
| Dependencias | `npm audit --omit=dev` |

Para verificar que la auditoría no da falsos negativos, planta un fichero con
`eval(`, `innerHTML =` y `postMessage(x, '*')` en `src/` y ejecútala: debe
reportar los tres hallazgos y salir con código 1.

Estado actual: **0 altas, 0 medias, 0 bajas**.

### 4.3 Rendimiento

```bash
npm run test:perf                         # 10 minutos (por defecto)
node tests/perf/profile.mjs --minutes 60  # sesión larga
```

Perfila la extensión bajo carga continua midiendo cuatro cosas:

- **Heap**: se fuerza `HeapProfiler.collectGarbage` antes de cada muestra —sin
  eso la curva mide basura pendiente de recoger, no memoria retenida, y
  cualquier conclusión sobre fugas es falsa— y se ajusta una recta por mínimos
  cuadrados sobre las muestras.
- **Event loop**: `PerformanceObserver` de `longtask` (> 50 ms) más un
  temporizador de deriva a 100 ms que mide directamente el retraso del bucle.
- **Latencia**: p95 de procesado de lista, medido dentro del propio worker.
- **CPU**: `TaskDuration` acumulada vía CDP.

Toda la instrumentación usa memoria constante (buffers circulares
preasignados); si el medidor creciera, su consumo se sumaría al de la extensión
y la detección de fugas daría falsos positivos.

Resultado de una ejecución de 3 minutos (~185 listas, 54 anuncios
interceptados):

| Métrica | Medido | Presupuesto |
|---|---|---|
| Crecimiento del heap | **1,2 KB/min** | < 64 KB/min |
| Pico de heap sobre línea base | **0,00 MB** | < 12 MB |
| Latencia p95 de procesado | **1,20 ms** | < 50 ms |
| Tareas largas en hilo principal | **0,00/min** | < 2/min |
| CPU del renderizador | 0,34 s en 3 min | — |

Los presupuestos están en la constante `BUDGET` al principio de
`tests/perf/profile.mjs`. El informe completo, con la serie de muestras del
heap, queda en `reports/perf-profile.json`.

### 4.4 Diagnóstico contra twitch.tv real

```bash
npm run live-check -- --discover 10 --seconds 60        # descubre canales en directo
npm run live-check -- --channels canal1,canal2 --seconds 90
npm run live-check -- --channels canal1,canal2 --no-extension   # línea base real
npm run live-check -- --channel canal1 --minutes 10 --headful
npm run live-report                                     # agrega todos los lotes
```

Los anuncios son un evento poco frecuente, así que un solo lote no concluye
nada. Conviene lanzar varios (cada invocación arranca un navegador con perfil
limpio, lo que reinicia el control de frecuencia publicitaria de Twitch) y
agregarlos con `live-report`.

**Esto no es una prueba automatizada y no emite un veredicto binario.** Contra
producción no hay determinismo: los anuncios dependen de la cuenta, la región,
el canal y la hora. Lo que hace es cargar el build en un Chrome real, ver
directos como espectador anónimo y registrar evidencia observable: listas
procesadas, `playerType` solicitados, anuncios detectados y sustituidos,
progreso del `<video>`, paradas y presencia de la pantalla de bloqueo.

No inicia sesión, no envía credenciales, no acepta banners de consentimiento y
no interactúa con la página salvo para silenciar el vídeo.

Cada carga de un canal nuevo como anónimo es una oportunidad de pre-roll, por
eso el modo barrido rota canales en lugar de esperar un mid-roll en uno solo.

Hay dos formas de control, y no son equivalentes. `--disabled` apaga el filtro
pero deja la extensión instalada; `--no-extension` lanza Chrome sin cargarla
siquiera, dejando como única instrumentación a CDP, que es pasiva. Solo la
segunda mide la exposición real a publicidad sin que nada nuestro toque la
página.

#### Verdad de referencia a nivel de cable

El indicador «¿hay un anuncio ahora?» no puede salir de la propia extensión, ni
del texto de la interfaz de Twitch (se probó: da cero tanto con filtro como sin
él). Se obtiene por CDP: el cuerpo HTTP se lee **antes** de que nuestro
JavaScript lo reescriba, así que es exactamente lo que Twitch sirvió, medido con
independencia del filtro.

La captura usa el dominio **`Fetch`**, no `Network`. `Network.getResponseBody`
solo funciona en la sesión que originó la petición, y sin la extensión cargada
las listas no pasan por las sesiones de worker que se instrumentan: la línea
base salía con cero cuerpos leídos y 29 fallos, inservible. `Fetch` pausa la
petición en fase de respuesta, cuando el cuerpo está disponible con certeza y en
el contexto correcto, sea cual sea el hilo que la originó.

Dos cuidados que hacen esto viable:

- **El patrón se restringe a listas de reproducción** (`*/v1/playlist/*` y
  `*.m3u8*`). Interceptar todo pausaría también los segmentos de vídeo y
  alteraría justamente lo que se quiere medir. Con el patrón acotado, la
  reproducción no se resiente: cero fotogramas congelados en las comprobaciones.
- **Toda petición pausada se reanuda pase lo que pase**, con `finally` y doble
  intento (`Fetch.continueResponse`, y `Fetch.continueRequest` como respaldo).
  Una sola petición colgada bloquearía la página.

El enganche se hace con `Target.setAutoAttach` sobre la sesión de la página, no
a nivel de navegador: alcanza a sus workers dedicados sin interferir con la
gestión de targets de Puppeteer, y `waitForDebuggerOnStart` garantiza que
`Fetch` queda activo antes de que el worker lance su primera petición.

**La métrica que cuenta es la fuga, no la detección.** Un primer intento comparó
«listas con anuncio detectadas» contra «listas con anuncio vistas en el cable» y
dio 72,7 %, lo que parecía una regresión. No lo era: ese denominador incluye las
listas de la señal alternativa que pide el propio prefetch, y esas **a veces
traen anuncios** —es justamente lo que registra un `backupMiss`—. Los dos
contadores no son comparables; de hecho en este barrido la extensión detectó más
listas con anuncio (47) que las que la captura del cable llegó a leer (30).

La métrica válida no admite esa ambigüedad: se anotan los URIs de los segmentos
que Twitch marcó como publicidad y se vigila si alguno **llega a descargarse**.
Un segmento de anuncio descargado es publicidad que el espectador vio. Cero
descargas es cero publicidad, se cuenten como se cuenten las listas.

#### Resultado agregado

3 lotes con navegador nuevo cada uno (perfil limpio reinicia el control de
frecuencia publicitaria de Twitch), 19 canales distintos, 36 observaciones,
36 minutos de emisión. `npm run live-report` reproduce esta tabla, que aquí solo
recoge los canales que llegaron a servir publicidad:

| canal | obs. | listas (cable) | seg. de anuncio servidos | **descargados** | sustit. | recort. | backup |
|---|---|---|---|---|---|---|---|
| misrravb | 2 | 170 | 128 | **0** | 9 | 19 | 28 |
| aldo_geo | 2 | 169 | 58 | **0** | 5 | 4 | 17 |
| roberttson | 3 | 234 | 36 | **0** | 0 | 0 | 4 |
| *(16 canales más)* | 25 | ~1 400 | 0 | 0 | 19 | 23 | 55 |

| | |
|---|---|
| Canales que sirvieron publicidad | 3 de 19 |
| Segmentos de anuncio servidos por Twitch | 222 |
| **Segmentos de anuncio descargados** | **0 de 222** |
| Uso de señal limpia frente a recorte | 87,4 % de aciertos de caché |
| Pantalla de bloqueo | 0 de 432 muestras |
| Vídeo congelado | 0 de 432 muestras |
| Paradas (`stalled`) / errores de `<video>` | 0 / 0 |

#### Cómo leer estas cifras

**Lo que sostienen:** de 222 segmentos publicitarios que Twitch sirvió en tres
emisiones distintas, ninguno llegó a descargarse. La salud de la reproducción
es intachable en 19 canales y 36 minutos: ni una pantalla de bloqueo, ni un
fotograma congelado, ni una parada, ni un error de `<video>`.

**Cobertura de la medición:** con la captura antigua (`Network`) los cuerpos se
perdían —la extensión detectaba 47 listas con anuncio y la captura solo leía
30—, así que aquel «0 de 222» solo cubría lo observado. Con la captura por
`Fetch` la cobertura es completa y los dos contadores por fin coinciden: ver la
comparación pareada más abajo, donde la extensión detectó **11 de 11**.

**Potencia de la muestra:** 3 canales con publicidad de 19 sigue siendo poco. La
publicidad no se puede forzar: depende de la cuenta, la región, el canal y la
hora. Estas cifras respaldan que el filtro funciona en producción; no
constituyen una tasa de fiabilidad general.

#### Comparación pareada: línea base contra filtro

Con la captura por `Fetch` ya operativa, dos pasadas sobre los **mismos 10
canales**, 60 s cada uno:

| | Sin extensión | Con filtro |
|---|---|---|
| Listas leídas del cable | **159** (0 fallos) | 336 (1 fallo) |
| Listas con marcadores de anuncio | 0 | 11 |
| Detectadas por la extensión | n/a | **11 de 11** |
| Segmentos de anuncio servidos | 0 | 98 |
| **Segmentos de anuncio descargados** | 0 | **0 de 98** |
| Vídeo congelado / paradas | 0 / 0 | 0 / 0 |

Marcador capturado en `elmariana`:

```
#EXT-X-DATERANGE:ID="stitched-ad-1787016283-30235000000",CLASS="twitch-stitched-ad",
START-DATE="2026-08-18T01:24:43.602Z",DURATION=30.235,X-TV-TWITCH-AD-URL="ht…
```

**Lo que esto resuelve:** la línea base ya funciona —159 cuerpos leídos sin un
solo fallo, frente a 0 leídos y 29 fallos con la implementación anterior— y la
captura del cable es ahora completa, que es justamente lo que permite el cotejo
exacto de **11 sobre 11**. La detección tiene por fin un denominador sólido.

**Lo que NO resuelve, pese a las apariencias:** que aparecieran anuncios con el
filtro y ninguno sin él **no dice nada** sobre si las reglas DNR influyen en la
inserción de publicidad. Las dos pasadas son secuenciales, separadas por unos
doce minutos, y el bloque detectado fue un mid-roll de las 01:24:43 que cayó
dentro de la segunda ventana. Es un confusor temporal, no una relación causal.

Responder de verdad a esa pregunta exige un diseño que aquí no se ha usado: dos
navegadores en paralelo sobre el mismo canal y la misma ventana temporal, o
muchas repeticiones alternando el orden. Mientras tanto **sigue sin
comprobarse** si bloquear los dominios de anuncios por DNR afecta a que Twitch
inserte publicidad.

#### Lo que esta prueba encontró y las demás no

La primera ejecución contra twitch.tv reveló que **la extensión no procesaba
absolutamente nada**, pese a que las 57 pruebas del simulador pasaban. Twitch
había migrado su infraestructura:

| | Asumido | Real (IVS Player 1.54) |
|---|---|---|
| Lista maestra | `/api/channel/hls/` | `/api/**v2**/channel/hls/` |
| Lista de medios | `video-weaver…/*.m3u8` | `<pop>.**playlist.ttvnw.net**/v1/playlist/…`, sin extensión |
| Segmentos | `video-weaver` | `*.hls.live-video.net`, `*.cloudfront.hls.ttvnw.net` |

Ninguno de los dos detectores de URL coincidía. El reconocimiento de URLs se
movió a `src/core/twitch-urls.js`, se escribió sobre la **ruta** (estable) en
lugar del host (cambia con el CDN y la región), se cubrió con URLs capturadas de
producción en `tests/unit/twitch-urls.test.js`, y se añadieron dos defensas
contra la próxima migración:

- La resolución de canal cae al último canal visto cuando la URL de lista no
  coincide de forma exacta, porque Twitch rota esas URLs al reasignar CDN.
- La petición de la señal alternativa parte de la URL de lista maestra que el
  propio reproductor acaba de usar, sustituyendo solo token y firma: así hereda
  automáticamente la ruta y los parámetros vigentes en lugar de codificarlos.

#### Dos defectos más, y su prueba de regresión

Un barrido anterior dejó una lista de 17 sin filtrar. Perseguir ese único fallo
destapó dos defectos, ninguno reproducible con el simulador tal como estaba:

**1. Los workers tardíos nunca aprendían el canal.** `broadcastMaster` recorría
los workers existentes *en ese instante*. El reproductor de Twitch resuelve la
lista maestra en el hilo principal y crea el worker **después**, así que la
difusión se perdía: el worker se quedaba sin canal, sin poder pedir la señal
alternativa, recortando en lugar de sustituir. Ahora el inyector retiene el
último mapa difundido y se lo reproduce a cada worker nuevo.

**2. Sin canal conocido no se filtraba nada.** El payload hacía `return
response` y el anuncio pasaba entero. Pero detectar y recortar no necesita el
canal —solo la sustitución por señal limpia lo necesita—, así que ahora se
procesa igualmente con un estado de canal desconocido. Es defensa en
profundidad: aunque el punto 1 vuelva a fallar, la publicidad no llega.

La prueba de regresión (`tests/e2e/adblock.e2e.test.js`) reproduce el escenario
real: la página resuelve la maestra y solo después crea el worker, con
`ads=always` para que el bloque empiece en la primerísima lista. Verifica las dos
cosas: que no se cuela ningún anuncio, y que la extensión acaba usando la señal
limpia (`backupHits > 0`), que es lo que demuestra que aprendió el canal.

Se comprobó que la prueba **falla** al revertir la corrección — un primer intento
de prueba de regresión pasaba con el código antiguo y por tanto no servía de
nada; se descartó y se rehízo.

#### Un cuarto defecto, reportado desde producción: «Sin conexión»

Al entrar en un canal con publicidad garantizada, el directo se quedaba en
**«Sin conexión»**, como si el canal no estuviera emitiendo.

La causa estaba en el estado `hold`. Cuando toda la ventana es publicidad, la
respuesta correcta es congelar la última ventana publicada. Pero en un pre-roll
en frío **no hay ninguna ventana anterior que congelar**: `lastWindow` está
vacío, y lo que se entregaba era una lista de directo con cero segmentos. Un
reproductor HLS interpreta eso como que el canal no emite. La prueba de
regresión, ejecutada contra el código anterior, recibió **74 listas vacías**.

La suite lo ocultaba por partida doble: una lista vacía pasa trivialmente
cualquier aserción de «no hay anuncios», y la prueba de continuidad toleraba
explícitamente hasta una lista vacía «del arranque en frío». Ahora se exige
cero.

La corrección tiene tres partes:

1. **`stripAds` ya no puede devolver una lista vacía.** Cuando no puede producir
   nada seguro devuelve `text: null` y `stats.starved`, y es el llamador quien
   decide. Una función que devuelve algo inservible es peor que una que avisa.
2. **En arranque en frío se espera a la señal limpia.** Es el único punto donde
   el filtro bloquea en red, y está justificado: el reproductor está esperando
   la lista de todos modos, y una respuesta lenta es preferible a una vacía. En
   el resto de casos el prefetch ya la tiene en caché y el camino sigue en ~1 ms.
3. **Si aun así no hay salida segura, se deja pasar el original** (métrica
   `failOpen`). Se verá el anuncio, pero el directo carga. Un stream que no
   arranca es peor fallo que un anuncio, y la disponibilidad manda sobre el
   filtrado.

#### Un quinto defecto: el interruptor no apagaba las reglas DNR

El barrido también reveló que `syncRulesets` solo sincronizaba el conjunto
`telemetry`: al desactivar el filtro, `ads` seguía bloqueando los dominios de
publicidad. El usuario creía tener la extensión apagada mientras seguía
alterando la carga de la página, y cualquier comparación «con filtro / sin
filtro» quedaba viciada. Ahora `ads` sigue al interruptor principal, y
`live-check.mjs` acepta `--no-extension` para obtener una línea base con Chrome
sin la extensión cargada siquiera.

#### Anuncio forzado: cómo probar el camino que Twitch no quiere darte

El problema práctico del diagnóstico anterior es que **Twitch casi nunca sirve
publicidad a una sesión anónima en headless**. El camino de anuncios —justo el
que falla— quedaba sin ejercitar sesión tras sesión, y la ausencia de anuncios
se confundía con un filtrado correcto.

```bash
npm run force-ad -- --channel <canal> --ad-seconds 55 --after 10
```

El anuncio se **inyecta en el cable** con el dominio `Fetch` de CDP: la lista de
medios que recibe el worker de Twitch llega marcada como publicidad, con la
misma señalización que usa el stitching de servidor (`DATERANGE` de clase
`twitch-stitched-ad` más `CUE-OUT`/`CUE-IN`). Todo lo demás es real: la página,
el reproductor, el worker, la extensión y la señal alternativa.

El detalle que hace válida la prueba es **no contaminar la señal alternativa**.
Si se le inyectara publicidad también a ella, el filtro la descartaría por sucia
y se estaría midiendo un escenario imposible. Se distinguen leyendo el
`player_type` incrustado en el JSON del token de usher: solo se marcan las
variantes del `site`, que es el reproductor de verdad.

```bash
npm run probe-types -- --discover 5 --rounds 3
```

Complementariamente, este otro script contesta sin navegador a la pregunta de la
que depende toda la arquitectura: *¿sigue existiendo un backend sin anuncios?*
Cada token nuevo equivale a una reconexión, que es cuando se sirve el pre-roll.

**El modo `--poison-backup` envenena también la señal alternativa**, dejando al
filtro sin ninguna salida limpia. Sirve para dos cosas. La primera, comprobar
que la extensión degrada con dignidad en el peor caso: medido sobre `nix`, el
directo sigue cargando (0 muestras de «Sin conexión», 0 sin vídeo) aunque se vea
el anuncio. La segunda importa más: **demuestra que `failOpen` se mueve**. Un
contador que siempre vale cero no distingue «no hubo fugas» de «el contador no
llega» —y este proyecto ya se comió ese error—, así que el cero solo cuenta
como evidencia si existe un escenario que lo hace subir. Con envenenamiento
sube a 27; sin él baja a 0.

Resultados finales sobre twitch.tv real, con el build de producción y un
pre-roll forzado de 50-55 s:

| | `nix` | `ow_esports` |
| --- | --- | --- |
| Listas con anuncio detectadas | 31 / 31 | 31 / 31 |
| Aciertos de señal limpia | 34 | 34 |
| **Anuncios no filtrados** | **0** | **0** |
| Calidad reproductor / alternativa | `720p60` / `720p60` | `720p60` / `720p60` |
| «Sin conexión» · sin vídeo · congelado | 0 · 0 · 0 | 0 · 0 · 0 |
| `waiting` / `stalled` | 1 / 0 | 1 / 0 |

Una advertencia sobre el informe: la línea «Listas por sesión CDP» **no** indica
qué hilo pidió cada lista. El dominio `Fetch` de la sesión de página intercepta
también las peticiones de sus workers dedicados, así que casi todo aparece como
`pagina`. Para saber si el worker las ve, el dato bueno es que la extensión las
procese: su hook vive dentro del worker.

#### Un sexto defecto: se empalmaba con un backend limitado a 480p

`BACKUP_PLAYER_TYPES` probaba `thunderdome` en primer lugar. Medido contra
producción, los backends **no ofrecen las mismas calidades**:

| `playerType` | Calidades ofrecidas |
| --- | --- |
| `site` (el real) | 1080p · 720p · 480p · 360p · 160p |
| `embed` | 1080p · 720p · 480p · 360p · 160p |
| `thunderdome` | 480p · 360p · 160p |
| `picture-by-picture` | 360p · 160p |
| `autoplay` | 360p · 160p · solo audio |

Con `thunderdome` en cabeza, cada anuncio dejaba al espectador clavado en 480p
durante todo el bloque, incumpliendo el requisito de conservación del bitrate.
Medido con anuncio forzado sobre `nix`: el reproductor pedía `1280x720` y la
señal alternativa se pedía en `852x480`, y la resolución del `<video>` caía a
852x480 sin recuperarse. `embed` es ad-free en las mismas 15 rondas que los
demás y trae la escalera completa, así que pasa a ser la primera opción. Los
otros quedan como red de seguridad: peor calidad es preferible a ver el anuncio.

`pickVariant` tenía además dos fallos latentes que solo se manifestaban cuando
la pista de calidad estaba vacía: se fiaba de `variants[0]` —y **el orden de
Twitch es arbitrario**, la 1080p puede ir la última y la 480p la primera— y no
descartaba la pista de solo audio, cuya sustitución habría dejado la imagen
congelada. Ahora ordena por ancho de banda, excluye las variantes sin
`RESOLUTION` y nunca baja de calidad si existe algo igual o mejor.

#### Un séptimo defecto: la maestra ya no dice cómo se llaman sus variantes

Twitch ha vuelto a cambiar el formato de la lista maestra. Las actuales no
emiten `#EXT-X-MEDIA` ni el atributo `VIDEO`; el nombre de la variante viaja en
`STABLE-VARIANT-ID` / `IVS-NAME`:

```
#EXT-X-STREAM-INF:BANDWIDTH=3322199,RESOLUTION=1280x720,CODECS="avc1.4D401F,mp4a.40.2",
  FRAME-RATE=60.000,STABLE-VARIANT-ID="720p60",IVS-NAME="720p60",IVS-VARIANT-SOURCE="transcode"
```

El parser leía solo `attrs.VIDEO`, así que **todas las variantes salían sin
nombre** y el emparejamiento por nombre de grupo —la vía exacta y preferente
para conservar la calidad— estaba muerto sin que ninguna prueba lo notara: los
fixtures del simulador seguían usando el formato antiguo. Se aceptan ahora las
tres formas.

Tras las correcciones, la misma prueba de anuncio forzado sobre `nix` (pre-roll
de 55 s): 31 de 31 listas con anuncio detectadas y sustituidas, `fail-open` a
cero, calidad pedida `720p60 1280x720` en ambos lados, resolución estable en
1280x720, cero fotogramas congelados y cero eventos `waiting`/`stalled`.

#### Un octavo defecto: segmentos fMP4 sin su inicializador

Twitch ha migrado buena parte de sus canales a **fMP4/CMAF**: los segmentos son
`.mp4` y llegan acompañados de un `#EXT-X-MAP` que apunta al segmento de
inicialización. Sin él, el reproductor no puede configurar el decodificador y no
pinta nada, por impecable que sea el resto de la lista. Medido sobre canales en
directo, conviven los dos formatos —unos sirven `.mp4` con `MAP`, otros `.ts`
sin él—, así que no vale asumir ninguno.

El empalme descarta segmentos, y ahí estaba el problema: en una lista con
pre-roll real, Twitch abre el bloque con `#EXT-X-DISCONTINUITY` y cuelga el
`#EXT-X-MAP` **del primer segmento de anuncio**, es decir, de uno de los que se
eliminan. Al recortar, el primer segmento de contenido conservado se quedaba
huérfano de inicializador. Y al empalmar con la señal alternativa ocurría algo
peor: se conserva la cabecera del origen —correcto, es lo que preserva el
bitrate—, pero esa cabecera puede traer el `#EXT-X-MAP` del flujo del origen
mientras se están sirviendo los segmentos del backup, que es otro flujo.

Sobrevivía por accidente: si el reproductor ya venía reproduciendo contenido,
MSE conserva la inicialización anterior y los segmentos del mismo canal y misma
variante son compatibles. Pero **en arranque en frío con pre-roll —el caso que
más importa— el reproductor no ha cargado ningún inicializador todavía**.

Ahora `initMapFor` busca la etiqueta hacia atrás (por los segmentos y por la
cabecera), el recorte la reengancha al primer segmento conservado y el empalme
sirve la del backup retirando la del origen. Verificado por el procedimiento de
siempre: neutralizada la corrección, 3 de las 4 pruebas nuevas fallan.

#### El contador que faltaba

`failOpen` —las veces que no se pudo producir ninguna lista segura y se devolvió
el original **con publicidad**— se contabilizaba en el worker y no llegaba a
ninguna parte. El puente del mundo aislado valida lo que viene de la página
contra una lista blanca de claves numéricas, y `failOpen` no estaba en ella: se
descartaba en silencio en la frontera de confianza, antes incluso de que el
service worker pudiera acumularlo.

El efecto práctico es que el contador **salía cero tanto si no había fugas como
si las había todas**, y era justo el dato que distingue «el filtro no se
activó» de «se activó y no encontró señal limpia». Cualquier medición previa
de «cero fugas» basada en él no valía como evidencia.

La causa de fondo era tener la lista de contadores duplicada en tres módulos
—worker, puente y service worker—, cada uno filtrando por su propia copia.
Ahora es una sola constante, `COUNTERS` en `src/core/constants.js`, que los tres
importan; olvidarse de un contador ha dejado de ser posible. Aparece en el popup
como *Anuncios no filtrados*, resaltado en cuanto deja de ser cero.

#### Moraleja

Un simulador determinista es imprescindible para verificar la lógica de empalme,
pero es estructuralmente incapaz de detectar deriva de infraestructura o
condiciones de carrera del reproductor real. **Los ocho defectos anteriores
pasaban las pruebas del simulador**, y los tres últimos ni siquiera eran
detectables ahí: sus fixtures usan el formato antiguo de lista maestra, un solo
backend alternativo y segmentos `.ts`, así que ni la deriva del parser, ni la
pérdida de calidad con `thunderdome`, ni la pérdida del inicializador fMP4
podían aflorar. Un fixture congelado envejece con el servicio que imita.

De ahí las tres capas: simulador para la lógica, diagnóstico contra producción
para la deriva, y **anuncio forzado** para el camino que producción se niega a
ejercitar. Y en las tres, la misma disciplina: comprobar que la prueba de
regresión **falla** sin la corrección. Una prueba que pasa con el código antiguo
no prueba nada, y ya ocurrió una vez en este proyecto.

---

## 5. Notas de rendimiento y memoria

- **Cero estructuras sin límite.** `weaverMap` (32), estados de canal (8), cola
  de URIs vistos (64) y muestras de latencia (128) son todas LRU o FIFO
  acotadas, con las cotas en `LIMITS` (`src/core/constants.js`).
- **Liberación determinista.** Los intervalos de calentamiento se cancelan al
  expulsar un canal y en `close`/`unload` del worker. Sin esto, hacer zapeo
  entre canales dejaría temporizadores huérfanos consumiendo CPU.
- **URLs de blob revocadas.** El blob parcheado se revoca en el siguiente turno
  del bucle de eventos: el worker ya lo retiene, y no revocarlo filtra entradas
  en el registro de object URLs (la fuga clásica de este patrón).
- **XHR síncrono, una sola vez.** Leer el código del worker exige un XHR
  síncrono porque el constructor de `Worker` es síncrono. El coste es de
  microsegundos —la URL es un `blob:`, memoria del propio proceso— y ocurre una
  vez por worker creado.
- **Service worker pasivo.** Sin temporizadores ni polling: puede ser suspendido
  en cualquier momento sin pérdida de estado. Las métricas llegan agregadas cada
  5 s en un único `sendMessage`.

## 6. Notas de seguridad

- **Mínimo privilegio**: `storage` y `declarativeNetRequest`. Nada de `tabs`,
  `cookies`, `webRequest`, `scripting` ni `<all_urls>`.
- **Hosts**: solo `https://*.twitch.tv/*` (donde se inyectan los content
  scripts y a cuyas pestañas avisa el service worker cuando cambia la
  configuración) y `https://*.ttvnw.net/*` (listas HLS). Nada por `http://`.
- **Canales privados** (incremento 10): el puente y el mundo MAIN se dan un
  canal de control en `document_start`, y cada worker del reproductor recibe
  un puerto propio. Configuración, métricas y diagnóstico viajan solo por
  ellos, nunca por `window.postMessage`, así que la página no puede apagar el
  filtro por mensajes. Sin canal, el worker arranca con el filtro encendido.
  `storage.local` queda solo para contextos de confianza (`setAccessLevel`,
  donde existe). Riesgo residual: un script que se ejecute antes que el
  nuestro, o una página que sustituya `Blob`, `URL` o `Worker` antes de crear
  su worker (este arrancaría sin filtro). El reproductor de Twitch incrustado
  en otras webs aplica los cambios del interruptor al recargar.
- **CSP estricta**: `script-src 'self'; object-src 'none'; base-uri 'none';
  form-action 'none'`. Sin `unsafe-eval` ni `unsafe-inline`.
- **Sin `web_accessible_resources`**: ninguna página web puede cargar código de
  la extensión.
- **`bridge.js` es la frontera de confianza.** Todo lo que llega del mundo MAIN
  —donde corre código de twitch.tv— se valida antes de reenviarse: solo números
  finitos dentro de rango y un `mode` de lista blanca. Los listeners de
  `message` verifican `event.source === window` y `event.origin`.
- **Sin credenciales.** Las peticiones auxiliares van con `credentials: 'omit'`:
  no se envían cookies ni el token de sesión del usuario a ningún sitio.
- **`textContent`, nunca `innerHTML`.** No hay una sola asignación de marcado en
  la UI de la extensión, que corre con privilegios elevados.
- **El Client-ID no es un secreto.** `kimne78kx3ncx6brgo4mv6wki5h1ko` es el
  identificador público del reproductor web anónimo, que viaja en texto plano en
  cada petición del propio twitch.tv. Se usa solo como respaldo cuando no se ha
  podido capturar el de la página.

## 7. Limitaciones conocidas

Conviene ser explícito sobre lo que puede romperse:

- **Twitch cambia su backend con frecuencia, y ya lo hizo durante este
  desarrollo.** La migración a `/api/v2/` y a `playlist.ttvnw.net` dejó la
  extensión inerte hasta que se corrigió (§4.4). Las dos superficies volátiles
  están aisladas y cubiertas por pruebas: `src/core/twitch-urls.js` para las
  rutas y `BACKUP_PLAYER_TYPES` en `src/core/constants.js` para los tipos de
  reproductor. Conviene ejecutar `npm run live-check` periódicamente: es lo
  único que detecta este tipo de deriva.
- **Los `playerType` sin inserción de anuncios pueden cambiar.** Hoy
  `thunderdome` funciona (verificado en producción). Si ninguno sirve, la
  extensión degrada automáticamente a `strip`: la reproducción sigue, sin
  anuncios, con un salto temporal.
- **Comprobaciones de integridad en GQL.** Twitch exige tokens de integridad en
  algunas operaciones. `PlaybackAccessToken` con el Client-ID anónimo funciona
  hoy, pero es el punto más frágil de la cadena.
- **Detección de parcheo.** El inyector preserva `Worker.prototype`, el nombre y
  la firma de `toString`, pero un reproductor que compruebe activamente el
  origen de su worker podría detectar la envoltura.
- **Máximo 1080p con el filtro encendido.** La señal limpia solo existe en H.264
  hasta 1080p, así que se ocultan las calidades superiores y las HEVC, AV1 y VP9
  (ver `ARQUITECTURA.md`).
- **El arranque en frío puede mostrar un hueco.** Ante un pre-roll con la caché
  fría, hay hasta ~2 s en estado `hold` antes de que entre la señal limpia. No
  se muestran anuncios; se espera.
- **Firefox requiere 128 o superior** por el soporte de `world: "MAIN"` en
  content scripts.
- **Uso.** Bloquear anuncios reduce los ingresos de los creadores que ves.
  Suscribirse a un canal elimina sus anuncios por la vía oficial.
