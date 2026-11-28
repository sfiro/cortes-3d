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
import { pickPoints } from './regions.js';
import { uniquePlanes } from './planes.js';

export { uniquePlanes };

export { pickPoints };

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
  shell: null,          // modelo vaciado: { solid } = modelo macizo original (conectores en la pared con refuerzo)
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

/** Espesor de una pieza a partir de un punto en una dirección (usando rayos). */
function thickness(m, origin, dir, maxLen = 1000) {
  const start = add(origin, scale(dir, 0.02));
  const end = add(origin, scale(dir, maxLen));
  const hits = m.rayCast(start, end);
  if (!hits.length) return 0;
  return hits[0].distance * maxLen;
}

/**
 * Puntos para conectores en un anillo (cara de corte de un modelo vaciado): dentro de la sección
 * maciza original (a Rb del borde exterior, para que el refuerzo no asome) y a menos de 0,8·Rb del
 * anillo (para que el refuerzo quede pegado a la pared).
 */
function shellPoints(solid, plane, ring, Rb, count, avoid = [], avoidDist = 0) {
  const local = solid.transform(worldToPlane(plane));
  const S = local.slice(0);
  free(local);
  const inner = S.offset(-Rb, 'Round');
  const near = ring.offset(Rb * 0.8, 'Round');
  const cand = inner.intersect(near);
  free(S, inner, near);
  if (cand.isEmpty()) { free(cand); return []; }
  // Cantidad automática según el tamaño del anillo
  const b = ring.bounds();
  const diag = Math.hypot(b.max[0] - b.min[0], b.max[1] - b.min[1]);
  const n = count === 'auto' ? (diag > 30 * Rb ? 3 : diag > 10 * Rb ? 2 : 1) : count;
  const pts = pickPoints(cand, 0, n, Rb * 3, avoid, avoidDist);
  free(cand);
  return pts;
}

/** Refuerzo cilíndrico (z0..z1 en el sistema local del conector), recortado al modelo macizo original. */
function bossSolid(R, z0, z1, at, solid) {
  const { Manifold } = M();
  const c = Manifold.cylinder(z1 - z0, R, R, 40).translate([0, 0, z0]);
  const w = c.transform(at);
  const clipped = w.intersect(solid);
  free(c, w);
  return clipped;
}

/** El refuerzo debe tocar su propia pieza y no invadir ninguna otra. */
function bossFits(boss, own, pieces) {
  if (boss.isEmpty()) return false;
  const bb = boss.boundingBox();
  for (let j = 0; j < pieces.length; j++) {
    const pb = pieces[j].boundingBox();
    if (pb.min[0] > bb.max[0] || pb.max[0] < bb.min[0] || pb.min[1] > bb.max[1] || pb.max[1] < bb.min[1] || pb.min[2] > bb.max[2] || pb.max[2] < bb.min[2]) {
      if (j === own) return false;
      continue;
    }
    const x = boss.intersect(pieces[j]);
    const v = Math.abs(x.volume());
    free(x);
    if (j === own ? v < 0.01 : v > 0.01) return false;
  }
  return true;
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
  const stats = { contacts: contacts.length, connectors: 0, faceTooSmall: 0, tooThin: 0, bosses: 0, bossVolume: 0, shell: !!o.shell };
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
      const toWorld = planeToWorld(plane);
      const n = plane.normal, nNeg = scale(n, -1);
      // Modelo vaciado: la cara de contacto es un anillo del grosor de la pared. Los conectores se
      // ponen junto a la pared con un REFUERZO (cilindro macizo pegado a su cara interior).
      const Rb = r + tol + o.wall;              // radio del refuerzo
      const Lb = o.depth + o.wall + 2 * tol + 1; // largo del refuerzo a cada lado del corte
      const pts = o.shell ? shellPoints(o.shell.solid, plane, region, Rb, o.count) : pickPoints(region, r + tol + o.wall, o.count, r * 5);
      if (!pts.length) stats.faceTooSmall++;
      let placed = 0;
      for (const p of pts) {
        const wp = planePointToWorld(plane, p);
        // Matriz local→mundo con el origen desplazado al punto del conector
        const at = toWorld.slice();
        at[12] = wp[0]; at[13] = wp[1]; at[14] = wp[2];
        let bossA = null, bossB = null;
        if (o.shell) {
          bossA = bossSolid(Rb, 0, Lb, at, o.shell.solid);   // dentro de A (lado +)
          bossB = bossSolid(Rb, -Lb, 0, at, o.shell.solid);  // dentro de B (lado −)
          // Cada refuerzo debe tocar su pieza y no meterse en ninguna otra
          if (!bossFits(bossA, a, pieces) || !bossFits(bossB, b, pieces)) { free(bossA, bossB); stats.tooThin++; continue; }
        }
        const roomA = thickness(bossA ?? pieces[a], wp, plane.normal);           // hacia +n (dentro de A)
        const roomB = thickness(bossB ?? pieces[b], wp, scale(plane.normal, -1)); // hacia −n (dentro de B)
        const skip = () => { free(bossA, bossB); stats.tooThin++; };
                if (o.type === 'pin') {
          // El pin entra en la pieza que tenga más espacio; la otra lo lleva pegado.
          const intoB = roomB >= roomA;
          const room = intoB ? roomB : roomA;
          const h = Math.min(o.depth, room - o.wall);
          if (h < Math.max(2, r)) { skip(); continue; }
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
          if (half < Math.max(2, r)) { skip(); continue; }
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
        if (bossA) {
          adds[a].push(bossA); adds[b].push(bossB);
          stats.bosses += 2;
          stats.bossVolume += Math.abs(bossA.volume()) + Math.abs(bossB.volume());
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
          const isA = c.a === idx;
          const avoidDist = o.radius + o.tolerance + o.wall + halfDiag + 1;
          // Pieza hueca: el número va en una pequeña placa pegada a la pared, junto al corte
          const pts = o.shell
            ? shellPoints(o.shell.solid, c.plane, c.region, halfDiag + 1, 1, used2D[ci], avoidDist)
            : pickPoints(c.region, halfDiag + 0.8, 1, 0, used2D[ci], o.radius + o.tolerance + halfDiag + 1);
          if (!pts.length) { free(cs); continue; }
          const [px, py] = pts[0];
          if (o.shell) {
            const at = planeToWorld(c.plane);
            const wp = planePointToWorld(c.plane, [px, py]);
            at[12] = wp[0]; at[13] = wp[1]; at[14] = wp[2];
            const padT = o.labelDepth + 1.5;
            const pad = bossSolid(halfDiag + 1, isA ? 0 : -padT, isA ? padT : 0, at, o.shell.solid);
            if (!bossFits(pad, idx, pieces)) { free(pad, cs); continue; }
            adds[idx].push(pad);
          }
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
