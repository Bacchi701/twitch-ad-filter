# twitch-seq-midroll-disc-alternativa

Mid-roll real de 4 pods, completo y sondeo a sondeo, en el que la alternativa `embed` trae una `DISCONTINUITY` propia en plena pausa. Es el único de los 13 mid-rolls capturados en la Fase 1b en el que ocurre. Además, las dos fuentes fechan el mismo segmento con más de 2 s de diferencia, como en `twitch-seq-midroll-desfase/`.

- **Origen:** captura del 4 de octubre de 2026 desde Node, sin navegador (canal ES, TS/H.264, variante 1080p60; sesión 8 de la captura, el mismo canal que la otra serie, media hora después). El crudo no se versiona.
- **Archivos:** 38 listas `site` (`site-079` a `site-116`) y 26 de la alternativa `embed` (`embed-042` a `embed-067`). El número es el del sondeo dentro de su sesión, y el instante de cada uno va en su cabecera (`t=+… s` desde la apertura de la sesión site).
- **Saneado:** el de las series `twitch-seq-*` (cabecera de cada archivo). Las líneas que empiezan por `# ` no son HLS.

## Qué pasa en la serie

| Tramo | Sondeos site | Instante |
|---|---|---|
| Directo previo | 079 y 080 | +343,1 y +347,3 s |
| Pausa (4 pods) | 081 a 113 | +351,2 a +499,8 s |
| El directo vuelve al borde de la lista | 107 | +475,3 s |
| Colapso de la ventana | 114 | +503,6 s |
| Directo | 115 y 116 | hasta +511,7 s, donde acaba la captura |

- **`DISCONTINUITY` de la alternativa:** en `embed-058` a `embed-061` (+456,7 a +474,8 s, durante el cuarto pod). Un segmento de **0,075 s** (PDT 22:13:53.900) y, detrás, `#EXT-X-DISCONTINUITY` y `#EXT-X-TWITCH-LIVE-SEQUENCE:5249` sobre el segmento siguiente (PDT 22:13:55.900): faltan 1,925 s de contenido y la lista lo declara. Va recorriendo la ventana (índice 12, 9, 6 y 3 de 15) y en `embed-062` ya ha salido. En site ese instante cae dentro del anuncio, así que la `DISCONTINUITY` solo existe en la alternativa.
- **Desfase de PDT** (PDT en site menos PDT en embed del mismo segmento): **−2,898 s al entrar** (site-080 y los segmentos de directo de site-081 a 085) y **−3,958 s al volver** (site-107 en adelante). Ejemplo al entrar: la secuencia global 5183 tiene PDT 22:11:41.002 en site-080 y 22:11:43.900 en embed-043.
- **El mismo segmento** se reconoce por la secuencia global: en embed, `MEDIA-SEQUENCE` más el índice; en site, la `EXT-X-TWITCH-LIVE-SEQUENCE` que numera el segmento que tiene debajo. Las dos van desplazadas con el mismo delta. Las URI no sirven: site y embed llevan nombres ficticios distintos.

## Casos de D-07 que cubre

| Caso de D-07 (anexo D del plan) | ¿Lo cubre? |
|---|---|
| `DISCONTINUITY` propia de la alternativa en plena pausa | Sí: embed-058 a 061 |
| Empalme de entrada con desfase de más de 2 s | Sí: −2,898 s |
| Empalme de vuelta con desfase de más de 2 s | Sí: −3,958 s |
| Repetición de lista de 8 a 10 s | No se vio en esta pausa. Ver la otra serie |
| Cambio de calidad en plena pausa | No hay dato real (una sola variante). Se puede simular sobre la serie |
| Una petición de la alternativa sin respuesta | No hay dato real (todas respondieron). Se puede simular quitando un sondeo embed |

Con el código heredado, el replay del 10 de octubre dio en esta pausa: la `DISCONTINUITY` de la alternativa eliminada en las 7 respuestas que la tenían en caché, 4 s de contenido repetido al entrar, un hueco de 2 s sin `DISCONTINUITY` al volver al origen y la única respuesta de las 342 que avanza más rápido que el reloj.

## Límites

- La sonda pide site cada 3,6 a 8,8 s y embed cada 5,6 a 13,4 s (3,590 a 8,833 s y 5,610 a 13,361 s entre respuestas consecutivas, según el registro de sondeos del crudo; con los `t=+… s` de las cabeceras, redondeados a 0,1 s, la resta puede dar 0,1 s más o menos); el reproductor pide cada 2 s y la extensión, cada 1,8 s. La ventana de la alternativa en un instante intermedio hay que reconstruirla con los segmentos de dos sondeos.
- Tras el colapso solo hay dos sondeos site (8 s): la captura acaba ahí.
- Una sola variante y un solo canal, de un solo día.
- Comprobado: cada archivo coincide línea a línea con su captura, salvo los valores saneados; el desfase se calculó por dos vías (secuencia global y ruta del segmento en el crudo) y coincide con el del replay del 10 de octubre, igual que los sondeos con la `DISCONTINUITY`.
