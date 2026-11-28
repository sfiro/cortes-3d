// Fase final: detectar caras de contacto entre piezas, colocar conectores, grabar números y
// calcular el orden de montaje.
//
// ¿Por qué al final y no en cada corte? Si se ponen conectores después de cada corte, un corte
// posterior podría partir un pin por la mitad. Haciéndolo sobre las piezas finales, todos los
// conectores quedan enteros.
//
// Cómo se detecta un contacto en un plano de corte P:
//   - Se lleva cada pieza al sistema local del plano (P pasa a ser z = 0).
//   - La pieza del lado + se "rebana" un poquito por encima (z = +eps) y la del lado − un poquito
//     por debajo (z = −eps). Así se obtiene la silueta 2D de la cara de cada una.
//   - La intersección de ambas siluetas es la zona de contacto real (CrossSection 2D).

import { M, free } from './context.js';
import { dot, worldToPlane, planeToWorld, planePointToWorld, scale, add, pointInPolygons, distToPolygons } from './geom.js';
import { textCrossSection } from './font.js';

export const DEFAULT_CONNECTOR_OPTS = {
  type: 'pin',          // 'pin' (macho-hembra), 'dowel' (clavija suelta), 'none'
  shape: 'round',       // 'round' | 'square'
  radius: 2.5,          // mm
  depth: 8,             // mm que entra el pin en la otra pieza
  tolerance: 0.2,       // holgura radial (mm)
  wall: 1.5,            // pared mínima alrededor del conector (mm)
  count: 'auto',        // número por contacto ('auto' o número)
  labels: true,         // grabar número de pieza
  labelDepth: 0.6,      // mm
};

function signedRange(m, plane) {
  const b = m.boundingBox();
  let lo = Infinity, hi = -Infinity;
  for (const x of [b.min[0], b.max[0]]) for (const y of [b.min[1], b.max[1]]) for (const z of [b.min[2], b.max[2]]) {
    const d = dot(plane.normal, [x, y, z]) - plane.offset;
    lo = Math.min(lo, d); hi = Math.max(hi, d);
  }
  return [lo, hi];
}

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

/**
 * Busca todas las zonas de contacto entre piezas sobre los planos de corte registrados.
 * @returns [{ plane, a (índice lado +), b (índice lado −), region: CrossSection, area }]
 */
export function findContacts(pieces, planes, { eps = 0.01, minArea = 1 } = {}) {
  const contacts = [];
  for (const plane of uniquePlanes(planes)) {
    const toLocal = worldToPlane(plane);
    const plus = [], minus = [];
    pieces.forEach((m, i) => {
      const [lo, hi] = signedRange(m, plane);
      if (lo > eps * 2 || hi < -eps * 2) return; // lejos del plano
      const local = m.transform(toLocal);
      const sp = local.slice(eps), sm = local.slice(-eps);
      free(local);
      if (sp.area() > 0) plus.push({ i, cs: sp }); else free(sp);
      if (sm.area() > 0) minus.push({ i, cs: sm }); else free(sm);
    });
    // Dos sólidos distintos cuyas secciones a +eps y −eps se solapan solo pueden estar tocándose
    // a través del plano: esa intersección es la cara de contacto (vale también para cortes finitos).
    for (const A of plus) {
      for (const B of minus) {
        if (A.i === B.i) continue;
        const region = A.cs.intersect(B.cs);
        const area = region.area();
        if (area >= minArea) contacts.push({ plane, a: A.i, b: B.i, region, area });
        else free(region);
      }
    }
    free(plus.map((x) => x.cs), minus.map((x) => x.cs));
  }
  return contacts;
}

/** Elige puntos para conectores dentro de una región: lejos del borde y separados entre sí. */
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

/** Espesor de una pieza a partir de un punto en una dirección (usando rayos). */
function thickness(m, origin, dir, maxLen = 1000) {
  const start = add(origin, scale(dir, 0.02));
  const end = add(origin, scale(dir, maxLen));
  const hits = m.rayCast(start, end);
  if (!hits.length) return 0;
  return hits[0].distance * maxLen;
}

/** Sólido del conector en coordenadas locales del plano: eje a lo largo de z, de z0 a z1. */
function connectorSolid(shape, r, z0, z1, taper = 1) {
  const { Manifold, CrossSection } = M();
  const h = z1 - z0;
  let s;
  if (shape === 'square') {
    const sq = CrossSection.square([2 * r, 2 * r], true);
    s = Manifold.extrude(sq, h, 0, 0, [taper, taper]);
    free(sq);
  } else {
    s = Manifold.cylinder(h, r, r * taper, 48);
  }
  const t = s.translate([0, 0, z0]);
  free(s);
  return t;
}

/**
 * Coloca conectores y números en las piezas finales.
 * @returns { pieces, extras (clavijas sueltas), contacts (info), labels, assembly }
 */
export function finalize(pieces, planes, userOpts = {}, onProgress = () => {}) {
  const { Manifold } = M();
  const o = { ...DEFAULT_CONNECTOR_OPTS, ...userOpts };
  // Se buscan TODOS los contactos (incluso caras pequeñas) para el orden de montaje;
  // después se decide en cuáles cabe un conector.
  const contacts = findContacts(pieces, planes, { minArea: 0.05 });
  onProgress(`Contactos encontrados: ${contacts.length}`);
  // Estadísticas para explicar al usuario qué pasó (y por qué faltan conectores si faltan)
  const stats = { contacts: contacts.length, connectors: 0, faceTooSmall: 0, tooThin: 0 };
  const markers = []; // geometría de los conectores para resaltarlos en el visor

  const adds = pieces.map(() => []);
  const subs = pieces.map(() => []);
  const extras = [];
  const info = [];
  const used2D = contacts.map(() => []); // puntos de conectores por contacto (para no tapar con números)

  if (o.type !== 'none') {
    contacts.forEach((c, ci) => {
      const { plane, a, b, region } = c;
      const r = o.radius, tol = o.tolerance;
      const pts = pickPoints(region, r + tol + o.wall, o.count, r * 5);
      if (!pts.length) stats.faceTooSmall++;
      const toWorld = planeToWorld(plane);
      const n = plane.normal, nNeg = scale(n, -1);
      let placed = 0;
      for (const p of pts) {
        const wp = planePointToWorld(plane, p);
        // Matriz local→mundo con el origen desplazado al punto del conector
        const at = toWorld.slice();
        at[12] = wp[0]; at[13] = wp[1]; at[14] = wp[2];
        const roomA = thickness(pieces[a], wp, plane.normal);           // hacia +n (dentro de A)
        const roomB = thickness(pieces[b], wp, scale(plane.normal, -1)); // hacia −n (dentro de B)
                if (o.type === 'pin') {
          // El pin entra en la pieza que tenga más espacio; la otra lo lleva pegado.
          const intoB = roomB >= roomA;
          const room = intoB ? roomB : roomA;
          const h = Math.min(o.depth, room - o.wall);
          if (h < Math.max(2, r)) { stats.tooThin++; continue; }
          // Marcadores: el pin va en la pieza que lo lleva, el agujero en la otra (mismo cilindro)
          const dir = intoB ? nNeg : n;
          const mid = add(wp, scale(dir, h / 2));
          markers.push({ piece: intoB ? a : b, kind: 'pin', center: mid, dir, radius: r, length: h, shape: o.shape });
          markers.push({ piece: intoB ? b : a, kind: 'hole', center: mid, dir, radius: r + tol, length: h, shape: o.shape });
          if (intoB) {
            // Pin pegado a A, sobresale hacia −n; agujero en B
            // (el pin entra 0.8 mm dentro de A para fusionarse bien; el agujero tiene holgura extra al fondo)
            const pin = connectorSolid(o.shape, r, -h, 0.8, 1);
            const hole = connectorSolid(o.shape, r + tol, -(h + tol * 2), 0.5);
            adds[a].push(pin.transform(at));
            subs[b].push(hole.transform(at));
            free(pin, hole);
          } else {
            const pin = connectorSolid(o.shape, r, -0.8, h, 1);
            const hole = connectorSolid(o.shape, r + tol, -0.5, h + tol * 2);
            adds[b].push(pin.transform(at));
            subs[a].push(hole.transform(at));
            free(pin, hole);
          }
        } else if (o.type === 'dowel') {
          const half = Math.min(o.depth / 2, roomA - o.wall, roomB - o.wall);
          if (half < Math.max(2, r)) { stats.tooThin++; continue; }
          markers.push({ piece: a, kind: 'hole', center: add(wp, scale(n, half / 2)), dir: n, radius: r + tol, length: half, shape: o.shape });
          markers.push({ piece: b, kind: 'hole', center: add(wp, scale(nNeg, half / 2)), dir: nNeg, radius: r + tol, length: half, shape: o.shape });
          markers.push({ piece: a, kind: 'pin', center: wp, dir: n, radius: r, length: 2 * half - 0.4, shape: o.shape });
          const hole = connectorSolid(o.shape, r + tol, -(half + tol * 2), half + tol * 2);
          subs[a].push(hole.transform(at));
          subs[b].push(hole.transform(at));
          free(hole);
          const dowel = connectorSolid(o.shape, r, 0, 2 * half - 0.4);
          extras.push({ manifold: dowel, note: `Clavija ${2 * half - 0.4 > 0 ? (2 * half - 0.4).toFixed(1) : 0} mm` });
        }
        used2D[ci].push(p);
        placed++;
        stats.connectors++;
      }
      info.push({ a, b, area: c.area, connectors: placed });
    });
  } else {
    contacts.forEach((c) => info.push({ a: c.a, b: c.b, area: c.area, connectors: 0 }));
  }

  // Números de pieza: orden por altura (de abajo a arriba) y luego X, para que sea intuitivo.
  const order = pieces.map((m, i) => ({ i, b: m.boundingBox() }))
    .sort((p, q) => (p.b.min[2] - q.b.min[2]) || (p.b.min[0] - q.b.min[0]))
    .map((x) => x.i);
  const number = new Array(pieces.length);
  order.forEach((idx, k) => { number[idx] = k + 1; });

  const labels = [];
  if (o.labels) {
    pieces.forEach((_, idx) => {
      // Cara de contacto más grande de esta pieza
      const own = contacts.map((c, ci) => ({ c, ci })).filter(({ c }) => c.a === idx || c.b === idx).sort((p, q) => q.c.area - p.c.area);
      for (const { c, ci } of own) {
        const text = String(number[idx]);
        let placed = false;
        for (let h = 10; h >= 2.5; h *= 0.8) {
          const { cs, width } = textCrossSection(text, h);
          const halfDiag = Math.hypot(width, h) / 2;
          const pts = pickPoints(c.region, halfDiag + 0.8, 1, 0, used2D[ci], o.radius + o.tolerance + halfDiag + 1);
          if (!pts.length) { free(cs); continue; }
          const [px, py] = pts[0];
          const isA = c.a === idx;
          const mirrored = isA ? cs.mirror([1, 0]) : cs;
          const moved = mirrored.translate([px, py]);
          const d = o.labelDepth;
          const prism = M().Manifold.extrude(moved, d + 0.3).translate([0, 0, isA ? -0.3 : -d]);
          subs[idx].push(prism.transform(planeToWorld(c.plane)));
          free(prism, moved, cs);
          if (isA) free(mirrored);
          used2D[ci].push([px, py]);
          labels.push({ piece: idx, number: number[idx], height: h });
          placed = true;
          break;
        }
        if (placed) break;
      }
    });
  }

  // Aplicar uniones y restas por pieza (en lote: más rápido y robusto)
  const out = pieces.map((m, i) => {
    let r = m;
    if (adds[i].length) {
      const u = Manifold.union([r, ...adds[i]]);
      if (r !== m) free(r);
      r = u;
    }
    if (subs[i].length) {
      const s = Manifold.union(subs[i]);
      const d = r.subtract(s);
      if (r !== m) free(r);
      free(s);
      r = d;
    }
    free(adds[i], subs[i]);
    onProgress(`Pieza ${i + 1}/${pieces.length} lista`);
    return r;
  });

  const assembly = assemblySequence(pieces, info, number);
  free(contacts.map((c) => c.region));
  return { pieces: out, extras, contacts: info, numbers: number, labels, assembly, stats, markers };
}

/**
 * Orden de montaje: recorrido en anchura del grafo de contactos empezando por la pieza más grande.
 * Cada paso une una pieza nueva a otra ya colocada, a través de su contacto de mayor área.
 */
export function assemblySequence(pieces, contacts, number) {
  const n = pieces.length;
  if (!n) return [];
  const vols = pieces.map((m) => Math.abs(m.volume()));
  const steps = [];
  const placed = new Set();
  const remaining = new Set([...Array(n).keys()]);
  while (remaining.size) {
    // Nuevo grupo (si hay piezas no conectadas): empieza por la más grande que falte.
    const start = [...remaining].sort((p, q) => vols[q] - vols[p])[0];
    placed.add(start); remaining.delete(start);
    steps.push({ step: steps.length + 1, text: steps.length ? `Grupo aparte: pieza #${number[start]} (no comparte cara plana con lo anterior; pegar a mano)` : `Base: pieza #${number[start]}`, piece: start, to: null });
    let grew = true;
    while (grew) {
      grew = false;
      let best = null;
      for (const c of contacts) {
        const inA = placed.has(c.a), inB = placed.has(c.b);
        if (inA === inB) continue;
        if (!best || c.area > best.area) best = c;
      }
      if (best) {
        const nu = placed.has(best.a) ? best.b : best.a;
        const old = nu === best.a ? best.b : best.a;
        placed.add(nu); remaining.delete(nu);
        steps.push({ step: steps.length + 1, text: `Une la pieza #${number[nu]} a la pieza #${number[old]}` + (best.connectors ? ` (${best.connectors} conector${best.connectors > 1 ? 'es' : ''})` : ''), piece: nu, to: old });
        grew = true;
      }
    }
  }
  return steps;
}
