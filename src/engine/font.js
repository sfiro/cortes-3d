// Fuente mínima de "7 segmentos" para grabar números de pieza sin depender de archivos de fuentes.
// Cada dígito es la unión de rectángulos (segmentos), así se convierte fácil en un CrossSection.

import { M, free } from './context.js';

//   a
// f   b
//   g
// e   c
//   d
const SEGMENTS = {
  0: 'abcdef', 1: 'bc', 2: 'abged', 3: 'abgcd', 4: 'fgbc', 5: 'afgcd', 6: 'afgedc', 7: 'abc', 8: 'abcdefg', 9: 'abcdfg',
  '-': 'g',
};

/**
 * Polígonos 2D de un texto numérico, centrado en el origen.
 * @param {string} text
 * @param {number} h alto del texto
 * @returns CrossSection (el que llama debe liberarlo)
 */
export function textCrossSection(text, h) {
  const { CrossSection } = M();
  const w = h * 0.55;          // ancho de un dígito
  const t = h * 0.16;          // grosor del trazo
  const gap = h * 0.22;        // espacio entre dígitos
  const chars = String(text).split('');
  const totalW = chars.length * w + (chars.length - 1) * gap;
  const rects = [];
  chars.forEach((ch, i) => {
    const x0 = -totalW / 2 + i * (w + gap);
    const y0 = -h / 2;
    const segs = SEGMENTS[ch] ?? '';
    const R = (x, y, sw, sh) => rects.push([[x, y], [x + sw, y], [x + sw, y + sh], [x, y + sh]]);
    for (const s of segs) {
      if (s === 'a') R(x0, y0 + h - t, w, t);
      if (s === 'g') R(x0, y0 + h / 2 - t / 2, w, t);
      if (s === 'd') R(x0, y0, w, t);
      if (s === 'f') R(x0, y0 + h / 2, t, h / 2);
      if (s === 'b') R(x0 + w - t, y0 + h / 2, t, h / 2);
      if (s === 'e') R(x0, y0, t, h / 2);
      if (s === 'c') R(x0 + w - t, y0, t, h / 2);
    }
  });
  const parts = rects.map((r) => CrossSection.ofPolygons([r]));
  const cs = CrossSection.union(parts);
  free(parts);
  return { cs, width: totalW, height: h };
}
