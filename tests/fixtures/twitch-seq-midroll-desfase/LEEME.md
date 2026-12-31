# twitch-seq-midroll-desfase

Mid-roll real de 4 pods, completo y sondeo a sondeo, en el que las dos fuentes fechan el mismo segmento con más de 2 s de diferencia. Es uno de los dos mid-rolls, de los 13 capturados en la Fase 1b, con un desfase de más de 2 s; el otro es `twitch-seq-midroll-disc-alternativa/`.

- **Origen:** captura del 4 de octubre de 2026 desde Node, sin navegador (canal ES, TS/H.264, variante 1080p60; sesión 4 de la captura). El crudo no se versiona.
- **Archivos:** 37 listas `site` (`site-070` a `site-106`) y 26 de la alternativa `embed` (`embed-037` a `embed-062`). El número es el del sondeo dentro de su sesión, y el instante de cada uno va en su cabecera (`t=+… s` desde la apertura de la sesión site).
- **Saneado:** el de las series `twitch-seq-*` (cabecera de cada archivo). Las líneas que empiezan por `# ` no son HLS.

## Qué pasa en la serie

| Tramo | Sondeos site | Instante |
|---|---|---|
| Directo previo | 070 y 071 | +300,9 y +304,9 s |
| Pausa (4 pods) | 072 a 102 | +309,0 a +456,9 s |
| El directo vuelve al borde de la lista | 098 | +432,9 s |
| Colapso de la ventana | 103 | +461,6 s |
| Directo | 104 a 106 | hasta +481,6 s |

- **Desfase de PDT** (PDT en site menos PDT en embed del mismo segmento): **−2,764 s al entrar** (site-071 y los segmentos de directo de site-072 a 076) y **−2,958 s al volver** (site-098 en adelante). Ejemplo al entrar: la secuencia global 5805 tiene PDT 21:41:34.602 en site-071 y 21:41:37.366 en embed-038.
- **El mismo segmento** se reconoce por la secuencia global: en embed, `MEDIA-SEQUENCE` más el índice; en site, la `EXT-X-TWITCH-LIVE-SEQUENCE` que numera el segmento que tiene debajo. Las dos van desplazadas con el mismo delta, así que la relación se conserva. Las URI no sirven: site y embed llevan nombres ficticios distintos.
- **En la alternativa, en plena pausa** (embed-039 a 043, de +317 a +346 s): un segmento de 2,567 s (PDT 21:42:15.366) y, tras el siguiente, un salto de PDT de 0,567 s **sin** `DISCONTINUITY` (de 21:42:17.933 a 21:42:20.500). El desfase no es el mismo al entrar y al volver.

## Casos de D-07 que cubre

| Caso de D-07 (anexo D del plan) | ¿Lo cubre? |
|---|---|
| Empalme de entrada con desfase de más de 2 s | Sí: −2,764 s |
| Empalme de vuelta con desfase de más de 2 s | Sí: −2,958 s |
| Repetición de lista de 8 a 10 s | Es una de las 3 pausas en las que se vio (una repetición de 8 s, con el código heredado y la ventana de la alternativa reconstruida). Aquí la cadencia es la de la sonda (3,6 a 9,2 s), no la del reproductor: sirve de entrada, no de comprobación a cadencia real |
| `DISCONTINUITY` propia de la alternativa | No: aquí el salto de la alternativa va sin `DISCONTINUITY`. Ver la otra serie |
| Cambio de calidad en plena pausa | No hay dato real (una sola variante). Se puede simular sobre la serie |
| Una petición de la alternativa sin respuesta | No hay dato real (todas respondieron). Se puede simular quitando un sondeo embed |

Con el código heredado, el replay del 10 de octubre dio en esta pausa 4 s de contenido repetido al entrar y un hueco de 2 s sin `DISCONTINUITY` al volver al origen.

## Límites

- La sonda pide site cada 3,6 a 9,2 s y embed cada 5,6 a 11,8 s (3,559 a 9,177 s y 5,643 a 11,849 s entre respuestas consecutivas, según el registro de sondeos del crudo; con los `t=+… s` de las cabeceras, redondeados a 0,1 s, la resta puede dar 0,1 s más o menos); el reproductor pide cada 2 s y la extensión, cada 1,8 s. La ventana de la alternativa en un instante intermedio hay que reconstruirla con los segmentos de dos sondeos.
- Una sola variante y un solo canal, de un solo día.
- Comprobado: cada archivo coincide línea a línea con su captura, salvo los valores saneados; el desfase se calculó por dos vías (secuencia global y ruta del segmento en el crudo) y coincide con el del replay del 10 de octubre.
