// Utilidades sobre listas de planos de corte.

import { dot } from './geom.js';

/** Quita planos repetidos (mismo plano con normal igual u opuesta). */
export function uniquePlanes(planes) {
  const out = [];
  for (const p of planes) {
    const dup = out.some((q) => {
      const d = dot(p.normal, q.normal);
      return (d > 0.99999 && Math.abs(p.offset - q.offset) < 1e-4) || (d < -0.99999 && Math.abs(p.offset + q.offset) < 1e-4);
    });
    if (!dup) out.push(p);
  }
  return out;
}

