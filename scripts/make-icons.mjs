#!/usr/bin/env node
/**
 * Genera los iconos PNG de la extensión sin dependencias externas.
 *
 * Se codifica el PNG a mano (cabecera + IHDR + IDAT deflactado + IEND) para no
 * arrastrar una librería de imágenes al árbol de dependencias: cada paquete
 * adicional es superficie de ataque en la cadena de suministro, y aquí solo
 * hacen falta cuatro cuadrados con un glifo.
 */

import { deflateSync } from 'node:zlib';
import { writeFileSync, mkdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = resolve(root, 'src', 'icons');

const PURPLE = [0x91, 0x47, 0xff];
const WHITE = [0xff, 0xff, 0xff];

/**
 * @param {string} type
 * @param {Buffer} data
 * @returns {Buffer}
 */
function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body) >>> 0);
  return Buffer.concat([length, body, crc]);
}

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

/** @param {Buffer} buf */
function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return c ^ -1;
}

/**
 * Icono: cuadrado morado con esquinas redondeadas y un glifo de "prohibido"
 * sobre una barra de reproducción.
 * @param {number} size
 * @returns {Buffer} PNG RGBA
 */
function renderIcon(size) {
  const stride = size * 4 + 1; // +1: byte de filtro por fila
  const raw = Buffer.alloc(stride * size);
  const radius = size * 0.22;
  const cx = size / 2;
  const cy = size / 2;
  const ringOuter = size * 0.34;
  const ringInner = size * 0.25;

  for (let y = 0; y < size; y++) {
    raw[y * stride] = 0; // filtro None
    for (let x = 0; x < size; x++) {
      const at = y * stride + 1 + x * 4;

      // Esquinas redondeadas: fuera del radio -> transparente.
      const dx = Math.max(radius - x, x - (size - radius), 0);
      const dy = Math.max(radius - y, y - (size - radius), 0);
      if (Math.hypot(dx, dy) > radius) {
        raw[at + 3] = 0;
        continue;
      }

      let color = PURPLE;
      const dist = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);

      // Anillo blanco.
      if (dist <= ringOuter && dist >= ringInner) color = WHITE;

      // Barra diagonal del símbolo de prohibición.
      const diag = Math.abs(x - y);
      if (dist < ringOuter && diag < size * 0.07) color = WHITE;

      raw[at] = color[0];
      raw[at + 1] = color[1];
      raw[at + 2] = color[2];
      raw[at + 3] = 255;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // profundidad de bits
  ihdr[9] = 6; // color RGBA
  ihdr[10] = 0; // compresión deflate
  ihdr[11] = 0; // filtro adaptativo
  ihdr[12] = 0; // sin entrelazado

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

mkdirSync(outDir, { recursive: true });
for (const size of [16, 32, 48, 128]) {
  const file = resolve(outDir, `icon-${size}.png`);
  writeFileSync(file, renderIcon(size));
  console.log(`icon-${size}.png`);
}
