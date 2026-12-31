# Arquitectura: decisiones y su porqué

Decisiones importantes desde el 23 de diciembre de 2026. La estructura del proyecto está en el `README.md`.

## 1. El reproductor solo recibe calidades que se pueden limpiar (23 de diciembre de 2026)

- **Decisión:** con el filtro encendido, `src/core/master-filter.js` quita de la lista de calidades las que son HEVC, AV1, VP9 o de más de 1080p.
- **Porqué:** la señal limpia es anónima y solo existe en H.264 hasta 1080p. En una calidad sin equivalente no hay con qué tapar el anuncio, y se veía en toda la sesión.
- **Coste:** no se puede ver a más de 1080p con el filtro encendido.
- **Fallo seguro:** si no hay ninguna calidad H.264, no se quita nada: el directo carga, aunque se vea el anuncio.
- **Descartado:** pedir la señal limpia con la sesión del usuario (obliga a leer su token) y esperar a la maestra alternativa para comparar (retrasa la apertura de cada canal).

## 2. La espera a la señal limpia es de 4,5 s por corte (23 de diciembre de 2026)

- **Decisión:** si la señal limpia deja de avanzar durante un anuncio, se espera hasta 4,5 s antes de dejarlo ver, y la espera se renueva cuando la señal vuelve. Sustituye a los 1,5 s por pausa anteriores. Si la petición falla o tarda más de 2 s, se prueba otra fuente limpia (`popout`, `mobile_web`).
- **Porqué:** el objetivo es no ver anuncios nunca, con una espera de menos de 6 s. Con una espera única para toda la pausa, el segundo o tercer corte ya no tenía ninguna: ampliarla sin renovarla seguía dejando pasar anuncios.
- **Medido:** en simulación, 0 s de anuncio con cortes de hasta 7 s, también con tres de 5 s en la misma pausa. El vídeo se para lo que falte cuando se acaba el colchón: 2 s en un corte de 5 s y 4 s en uno de 7 s.
- **Coste:** supera el objetivo de 2 s de congelamiento por pausa en cortes largos. En un pre-roll sin ninguna señal limpia, el canal tarda 4,5 s en arrancar, y no 1,5.
- **Al volver de un corte largo**, el borde de la lista recupera de golpe lo pendiente (la cláusula `a.borde` del verificador), sin saltarse contenido.
- **Límite:** en Twitch real, las cuatro fuentes limpias medidas avanzan a la vez, con los mismos huecos. Cambiar de fuente cubre una petición fallida, no un corte de la propia emisión. Pasados los 4,5 s se ve el anuncio (fallo seguro).
