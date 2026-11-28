// Elegir puntos dentro de una región 2D (CrossSection): para conectores, números y agujeros de escape.

import { free } from './context.js';
import { pointInPolygons, distToPolygons } from './geom.js';

/** Elige puntos dentro de una región: lejos del borde y separados entre sí. */
export function pickPoints(region, clearance, count, spacing, avoid = [], avoidDist = 0) {
  const inset = region.offset(-clearance, 'Round');
  if (inset.isEmpty()) { free(inset); return []; }
  const regionPolys = region.toPolygons();
  const comps = inset.decompose();
  free(inset);
  const result = [];
  for (const comp of comps) {
    const polys = comp.toPolygons();
    const b = comp.bounds();
    const w = b.max[0] - b.min[0], h = b.max[1] - b.min[1];
    const step = Math.max(Math.max(w, h) / 24, 0.2);
    const cands = [];
    for (let x = b.min[0] + step / 2; x <= b.max[0]; x += step) {
      for (let y = b.min[1] + step / 2; y <= b.max[1]; y += step) {
        const p = [x, y];
        if (!pointInPolygons(p, polys)) continue;
        if (avoid.some((q) => Math.hypot(q[0] - x, q[1] - y) < avoidDist)) continue;
        cands.push({ p, edge: distToPolygons(p, regionPolys) });
      }
    }
    if (!cands.length) {
      // Región muy delgada: usamos un vértice del propio contorno interior.
      if (polys[0]?.length) cands.push({ p: polys[0][0], edge: clearance });
      else continue;
    }
    const n = count === 'auto' ? (comp.area() > (spacing * 2) ** 2 ? 2 : 1) : count;
    let chosen;
    cands.sort((p, q) => q.edge - p.edge);
    if (n <= 1) {
      // Un solo conector: el punto más alejado del borde (la zona más gruesa de la cara).
      chosen = [cands[0].p];
    } else {
      // Varios: k-means (Lloyd) sobre los puntos válidos => quedan repartidos de forma pareja
      // (en un disco, 2 quedan enfrentados y 3 en triángulo). Se inicia con muestreo del más lejano.
      let centers = [cands[0].p];
      while (centers.length < n && centers.length < cands.length) {
        let best = null, bestD = -1;
        for (const c of cands) {
          const d = Math.min(...centers.map((q) => Math.hypot(q[0] - c.p[0], q[1] - c.p[1])));
          if (d > bestD) { bestD = d; best = c.p; }
        }
        centers.push(best);
      }
      for (let it = 0; it < 12; it++) {
        const acc = centers.map(() => [0, 0, 0]);
        for (const c of cands) {
          let k = 0, kd = Infinity;
          centers.forEach((q, j) => { const d = Math.hypot(q[0] - c.p[0], q[1] - c.p[1]); if (d < kd) { kd = d; k = j; } });
          acc[k][0] += c.p[0]; acc[k][1] += c.p[1]; acc[k][2]++;
        }
        centers = centers.map((q, j) => (acc[j][2] ? [acc[j][0] / acc[j][2], acc[j][1] / acc[j][2]] : q));
      }
      // Ajustar cada centro al punto válido más cercano (el centroide podría caer fuera de una región cóncava)
      chosen = [];
      for (const q of centers) {
        let best = null, bd = Infinity;
        for (const c of cands) { const d = Math.hypot(q[0] - c.p[0], q[1] - c.p[1]); if (d < bd) { bd = d; best = c.p; } }
        if (best && chosen.every((r) => Math.hypot(r[0] - best[0], r[1] - best[1]) >= spacing)) chosen.push(best);
      }
      if (!chosen.length) chosen = [cands[0].p];
    }
    result.push(...chosen);
  }
  free(comps);
  return result;
}

