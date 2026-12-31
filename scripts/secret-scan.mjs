#!/usr/bin/env node
/**
 * Escáner de datos sensibles: lo usan los hooks de git (.githooks/) y el CI.
 * La lógica y las reglas están en scripts/secret-scan-lib.mjs.
 *
 * Uso:
 *   node scripts/secret-scan.mjs                 (equivale a --staged)
 *   node scripts/secret-scan.mjs --staged        contenido preparado (índice de git)
 *   node scripts/secret-scan.mjs --all           todo lo versionable (rastreado + no ignorado)
 *   node scripts/secret-scan.mjs --message <f>   un mensaje de commit (hook commit-msg)
 *   node scripts/secret-scan.mjs a.m3u8 …        archivos concretos del disco
 *
 * Códigos de salida: 0 limpio, 1 hallazgos, 2 error interno. Nunca imprime un
 * valor completo. Este archivo SIEMPRE ejecuta el escaneo (no comprueba si es
 * el módulo principal): así un fallo de esa comprobación no puede dejar pasar
 * un commit en silencio.
 */
import { run } from './secret-scan-lib.mjs';

try {
  process.exitCode = run(process.argv.slice(2));
} catch (err) {
  console.error(`secret-scan: error interno (${err.message}); se bloquea por seguridad.`);
  process.exitCode = 2;
}
