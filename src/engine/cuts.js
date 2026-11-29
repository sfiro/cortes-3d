// Cortes básicos: manual (plano libre, infinito o finito), cuadrícula y radial.
//
// Idea central: un corte plano separa cada pieza en dos sólidos cerrados. Manifold hace esto con
// splitByPlane (plano infinito) o split(cortador) (un sólido cualquiera usado como "cuchillo"),
// y tapa automáticamente la cara del corte, así que cada pieza sigue siendo imprimible.
//
// Cada función devuelve las piezas nuevas y la lista de planos usados. Esos planos se guardan para
// colocar después los conectores en las caras de contacto entre piezas.

import { M, free } from './context.js';
import { dot, normalize, cross, alignZ, boxSize, boxCenter } from './geom.js';

/** Invierte la orientación de un sólido (un hueco, que tiene volumen negativo, pasa a ser un sólido normal). */
function flip(m) {
  const { Manifold, Mesh } = M();
  const mesh = m.getMesh();
  const tv = mesh.triVerts;
  const rev = new Uint32Array(tv.length);
  for (let t = 0; t < tv.length; t += 3) { rev[t] = tv[t]; rev[t + 1] = tv[t + 2]; rev[t + 2] = tv[t + 1]; }
  const nm = new Mesh({ numProp: mesh.numProp, vertProperties: mesh.vertProperties, triVerts: rev });
  nm.merge();
  return Manifold.ofMesh(nm);
}

function boxInside(inner, outer) {
  return inner.min.every((v, k) => v >= outer.min[k] - 1e-6) && inner.max.every((v, k) => v <= outer.max[k] + 1e-6);
}

/**
 * Separa piezas que quedaron sueltas (componentes desconectadas) y descarta astillas muy pequeñas.
 *
 * Ojo con los modelos vaciados: decompose() separa también un HUECO CERRADO como componente aparte
 * (con volumen negativo), y la pieza que lo rodea quedaría maciza. Por eso cada hueco se vuelve a
 * restar de la pieza que lo contiene.
 * @param {Manifold[]} manifolds
 * @param {number} minVolume volumen mínimo para conservar un fragmento
 */
export function decomposeAll(manifolds, minVolume = 0) {
  const { Manifold } = M();
  const out = [];
  for (const m of manifolds) {
    if (m.isEmpty()) { free(m); continue; }
    const parts = m.decompose();
    free(m);
    const solids = [], voids = [];
    for (const p of parts) {
      const v = p.volume();
      if (Math.abs(v) <= minVolume) free(p);
      else if (v > 0) solids.push(p);
      else voids.push(p);
    }
    if (!voids.length) { out.push(...solids); continue; }
    // Cada hueco va a la pieza más pequeña cuya caja lo contiene
    const boxes = solids.map((s) => s.boundingBox());
    const holesOf = solids.map(() => []);
    for (const vd of voids) {
      const vb = vd.boundingBox();
      let best = -1, bestVol = Infinity;
      solids.forEach((s, i) => {
        if (!boxInside(vb, boxes[i])) return;
        const vol = s.volume();
        if (vol < bestVol) { bestVol = vol; best = i; }
      });
      if (best >= 0) holesOf[best].push(flip(vd));
      free(vd);
    }
    solids.forEach((s, i) => {
      if (!holesOf[i].length) { out.push(s); return; }
      const u = Manifold.union(holesOf[i]);
      out.push(s.subtract(u));
      free(s, u, holesOf[i]);
    });
  }
  return out;
}

/** Un plano corta a una pieza si su caja envolvente cruza el plano. */
function crosses(m, plane) {
  const b = m.boundingBox();
  let lo = Infinity, hi = -Infinity;
  for (const x of [b.min[0], b.max[0]]) for (const y of [b.min[1], b.max[1]]) for (const z of [b.min[2], b.max[2]]) {
    const d = dot(plane.normal, [x, y, z]) - plane.offset;
    lo = Math.min(lo, d); hi = Math.max(hi, d);
  }
  return lo < -1e-9 && hi > 1e-9;
}

/** Corta un conjunto de piezas con un plano infinito. */
export function splitByPlane(pieces, plane, { minVolume = 0, only = null } = {}) {
  const out = [];
  pieces.forEach((m, i) => {
    if ((only && !only.includes(i)) || !crosses(m, plane)) { out.push(m); return; }
    const [pos, neg] = m.splitByPlane(plane.normal, plane.offset);
    free(m);
    out.push(pos, neg);
  });
  return decomposeAll(out, minVolume);
}

/**
 * Corte manual. El plano viene del gizmo de la interfaz:
 *   center: punto del plano, u/v: ejes en el plano, n: normal, width/height: tamaño si es finito.
 * Si el plano es finito, solo se corta la zona que cubre el rectángulo (como en LuBan) usando
 * una caja delgada-larga como cortador.
 */
export function manualCut(pieces, opts) {
  const { center, n, u, width, height, infinite = true, only = null, minVolume = 0 } = opts;
  const normal = normalize(n);
  const plane = { normal, offset: dot(normal, center) };
  if (infinite) return { pieces: splitByPlane(pieces, plane, { minVolume, only }), planes: [plane] };

  const { Manifold } = M();
  const uu = normalize(u);
  const vv = cross(normal, uu);
  const D = 1e5; // profundidad del cortador hacia el lado positivo
  const box = Manifold.cube([width, height, D], false).translate([-width / 2, -height / 2, 0]);
  const mat = [uu[0], uu[1], uu[2], 0, vv[0], vv[1], vv[2], 0, normal[0], normal[1], normal[2], 0, center[0], center[1], center[2], 1];
  const cutter = box.transform(mat);
  free(box);
  const out = [];
  pieces.forEach((m, i) => {
    if (only && !only.includes(i)) { out.push(m); return; }
    const [inside, outside] = m.split(cutter);
    free(m);
    out.push(inside, outside);
  });
  free(cutter);
  return { pieces: decomposeAll(out, minVolume), planes: [plane] };
}

/** Planos de una cuadrícula: counts = divisiones por eje [nx,ny,nz], offsets = desplazamiento en mm. */
export function gridPlanes(box, counts, offsets = [0, 0, 0]) {
  const size = boxSize(box);
  const planes = [];
  for (let k = 0; k < 3; k++) {
    const n = Math.max(1, Math.round(counts[k]));
    const normal = [0, 0, 0]; normal[k] = 1;
    for (let i = 1; i < n; i++) {
      planes.push({ normal, offset: box.min[k] + (i * size[k]) / n + (offsets[k] || 0) });
    }
  }
  return planes;
}

export function gridCut(pieces, box, counts, offsets, { minVolume = 0 } = {}) {
  const planes = gridPlanes(box, counts, offsets);
  let cur = pieces;
  for (const p of planes) cur = splitByPlane(cur, p, { minVolume });
  return { pieces: cur, planes };
}

const AXIS = { x: [1, 0, 0], y: [0, 1, 0], z: [0, 0, 1] };

/**
 * Planos (para conectores) y cuñas (para cortar) de un corte radial alrededor de un eje.
 * sectors: número de gajos; angleOffset en grados; rings: cortes cilíndricos concéntricos.
 */
export function radialGeometry({ axis = 'z', center, sectors, angleOffset = 0 }) {
  const a = AXIS[axis];
  const frame = alignZ(a, center); // local z = eje radial
  const u = [frame[0], frame[1], frame[2]];
  const v = [frame[4], frame[5], frame[6]];
  const planes = [];
  for (let i = 0; i < sectors; i++) {
    const ang = ((angleOffset + (360 * i) / sectors) * Math.PI) / 180;
    // Dirección radial del borde del gajo y normal del plano que lo contiene
    const r = [Math.cos(ang) * u[0] + Math.sin(ang) * v[0], Math.cos(ang) * u[1] + Math.sin(ang) * v[1], Math.cos(ang) * u[2] + Math.sin(ang) * v[2]];
    const normal = normalize(cross(a, r));
    planes.push({ normal, offset: dot(normal, center) });
  }
  return { frame, planes };
}

export function radialCut(pieces, { axis = 'z', center, sectors = 6, angleOffset = 0, rings = 0, maxRadius, minVolume = 0 }) {
  const { Manifold, CrossSection } = M();
  const { frame, planes } = radialGeometry({ axis, center, sectors, angleOffset });
  const R = maxRadius * 4 + 10;
  const L = 1e5;
  const cutters = [];

  if (sectors >= 2) {
    for (let i = 0; i < sectors; i++) {
      const a0 = angleOffset + (360 * i) / sectors;
      const a1 = angleOffset + (360 * (i + 1)) / sectors;
      const pts = [[0, 0]];
      const steps = Math.max(2, Math.ceil((a1 - a0) / 10));
      for (let s = 0; s <= steps; s++) {
        const t = ((a0 + ((a1 - a0) * s) / steps) * Math.PI) / 180;
        pts.push([R * Math.cos(t), R * Math.sin(t)]);
      }
      const cs = CrossSection.ofPolygons([pts]);
      const wedge = Manifold.extrude(cs, L, 0, 0, [1, 1], true);
      cutters.push(wedge.transform(frame));
      free(cs, wedge);
    }
  } else {
    cutters.push(null); // sin gajos: solo anillos
  }

  // Anillos: cilindros concéntricos que separan las capas desde el eje hacia afuera.
  const ringShells = [];
  if (rings > 0) {
    for (let k = 0; k <= rings; k++) {
      const rIn = (maxRadius * k) / (rings + 1);
      const rOut = k === rings ? R : (maxRadius * (k + 1)) / (rings + 1);
      const outer = Manifold.cylinder(L, rOut, rOut, 96, true);
      let shell = outer;
      if (rIn > 0) {
        const inner = Manifold.cylinder(L, rIn, rIn, 96, true);
        shell = outer.subtract(inner);
        free(outer, inner);
      }
      ringShells.push(shell.transform(frame));
      free(shell);
    }
  }

  const out = [];
  for (const m of pieces) {
    for (const w of cutters) {
      const sector = w ? m.intersect(w) : m;
      if (ringShells.length) {
        for (const r of ringShells) out.push(sector.intersect(r));
        if (w) free(sector);
      } else {
        out.push(sector);
      }
    }
    if (cutters[0] || ringShells.length) free(m);
  }
  free(cutters.filter(Boolean), ringShells);
  return { pieces: decomposeAll(out, minVolume), planes: sectors >= 2 ? planes : [] };
}

/** Radio máximo del modelo respecto a un eje que pasa por 'center' (para dimensionar el corte radial). */
export function maxRadiusAround(box, axis, center) {
  const a = AXIS[axis];
  let r = 0;
  for (const x of [box.min[0], box.max[0]]) for (const y of [box.min[1], box.max[1]]) for (const z of [box.min[2], box.max[2]]) {
    const d = [x - center[0], y - center[1], z - center[2]];
    const along = dot(d, a);
    r = Math.max(r, Math.hypot(d[0] - a[0] * along, d[1] - a[1] * along, d[2] - a[2] * along));
  }
  return r;
}

export { boxCenter };

/**
 * Une varias piezas en una sola, eliminando los cortes que hay ENTRE ellas (las demás no cambian).
 * Las piezas comparten exactamente la cara de corte, así que la unión booleana la hace desaparecer
 * y la pieza queda continua. Si el modelo está vaciado, los huecos de ambas también se juntan.
 *
 * @param pieces   todas las piezas actuales
 * @param indices  índices de las piezas a unir (2 o más)
 * @returns { pieces (nueva lista), merged (índice de la pieza unida en la nueva lista) }
 * @throws si las piezas no se tocan entre sí (no formarían una pieza continua)
 */
export function mergePieces(pieces, indices, { minVolume = 0 } = {}) {
  const { Manifold } = M();
  const sel = [...new Set(indices)].filter((i) => i >= 0 && i < pieces.length).sort((a, b) => a - b);
  if (sel.length < 2) throw new Error('Selecciona al menos 2 piezas para unir.');
  const union = Manifold.union(sel.map((i) => pieces[i]));
  // Si no se tocan, la unión queda en varios trozos sueltos: no es una pieza.
  const parts = decomposeAll([union], minVolume);
  if (parts.length !== 1) {
    free(parts);
    throw new Error('Las piezas seleccionadas no se tocan entre sí (no comparten una cara de corte). Selecciona piezas vecinas.');
  }
  const out = [];
  pieces.forEach((m, i) => {
    if (i === sel[0]) out.push(parts[0]);
    else if (!sel.includes(i)) out.push(m.simplify(0));
  });
  return { pieces: out, merged: sel[0] };
}
