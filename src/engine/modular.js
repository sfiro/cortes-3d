// Corte modular automático, inspirado en "Chopper: Partitioning Models into 3D-Printable Parts"
// (Luo, Baran, Rusinkiewicz, Matusik — SIGGRAPH Asia 2012).
//
// Resumen del algoritmo:
//   - El modelo se parte con un árbol BSP de cortes planos: cada corte divide UNA pieza en dos.
//   - Búsqueda en haz (beam search): en cada paso se conservan las B mejores particiones parciales.
//     A cada una se le prueba cortar su pieza más "grande" (la que más impresiones necesitaría)
//     con muchos planos candidatos (13 direcciones + ejes principales × varios desplazamientos).
//   - Cada partición se puntúa con una función objetivo (menor = mejor):
//       · número estimado de piezas/impresiones (lo principal)
//       · área de las costuras (cortes más pequeños = menos visibles y menos pegamento)
//       · costuras demasiado finas para alojar un conector
//       · fragmentos diminutos (frágiles / molestos de imprimir)
//   - Termina cuando todas las piezas caben en el volumen de impresión.
//
// Para que sea rápido con escaneos de cientos de miles de triángulos, la búsqueda se hace sobre una
// malla simplificada ("proxy") y luego se repiten los mismos cortes sobre la malla completa.

import { M, free } from './context.js';
import { dot, normalize, candidateDirections, principalAxes, extentsAlong, worldToPlane, boxSize, boxCenter } from './geom.js';
import { simplifyWithTolerance } from './repair.js';
import { decomposeAll } from './cuts.js';

export const DEFAULT_MODULAR_OPTS = {
  printer: [220, 220, 250], // volumen de impresión (mm)
  margin: 2,                // margen de seguridad por eje (mm)
  beamWidth: 3,
  maxCuts: 30,
  offsetsPerDir: 6,
  diagonals: true,
  connectorRadius: 2.5,     // para premiar cortes que admiten conector
  proxyTris: 6000,
  weights: { parts: 1, seam: 0.25, connector: 0.4, fragment: 0.6 },
};

/** Dimensiones mínimas (ordenadas de mayor a menor) entre la caja alineada a ejes y la caja PCA. */
function pieceDims(m) {
  const mesh = m.getMesh();
  const np = mesh.numProp;
  let verts = mesh.vertProperties;
  if (np !== 3) {
    const n = verts.length / np;
    const v3 = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) { v3[3 * i] = verts[np * i]; v3[3 * i + 1] = verts[np * i + 1]; v3[3 * i + 2] = verts[np * i + 2]; }
    verts = v3;
  }
  const aabb = boxSize(m.boundingBox()).sort((a, b) => b - a);
  if (verts.length < 12) return { dims: aabb, verts };
  const { axes } = principalAxes(verts);
  const obb = extentsAlong(verts, axes).map(([lo, hi]) => hi - lo).sort((a, b) => b - a);
  const vol = (d) => d[0] * d[1] * d[2];
  return { dims: vol(obb) < vol(aabb) ? obb : aabb, verts, axes };
}

/** Cuántas impresiones necesitaría una pieza (1 = cabe). Versión entera y versión continua. */
function estimate(dims, printer) {
  const P = printer.slice().sort((a, b) => b - a);
  const ratio = dims.map((d, i) => d / P[i]);
  const whole = ratio.reduce((acc, r) => acc * Math.max(1, Math.ceil(r - 1e-9)), 1);
  const cont = ratio.reduce((acc, r) => acc * Math.max(1, r), 1);
  return { fits: ratio.every((r) => r <= 1 + 1e-9), whole, cont };
}

function makeNode(m, region, opts) {
  const { dims: raw, verts, axes } = pieceDims(m);
  // La malla proxy puede ser hasta 'tol' más pequeña que la real: inflamos las medidas.
  const dims = raw.map((d) => d + 2 * (opts._proxyTol || 0));
  const e = estimate(dims, opts._printer);
  return { m, region, dims, verts, axes, ...e, bbox: m.boundingBox(), volume: Math.abs(m.volume()) };
}

function scoreState(state, opts) {
  const w = opts.weights;
  const parts = state.nodes.reduce((s, n) => s + n.whole + 0.15 * (n.cont - 1), 0);
  const frags = state.nodes.filter((n) => n.volume < opts._fragVolume).length;
  return w.parts * parts + w.seam * state.seam + w.connector * state.badSeams + w.fragment * frags + 0.02 * state.nodes.length;
}

/** Área de la sección de corte y si admite al menos un conector. */
function cutSection(m, plane, connectorClear) {
  const local = m.transform(worldToPlane(plane));
  const cs = local.slice(0);
  free(local);
  const area = cs.area();
  const comps = cs.decompose();
  let bad = 0;
  for (const c of comps) {
    const inset = c.offset(-connectorClear, 'Round');
    if (inset.isEmpty()) bad++;
    free(inset);
  }
  free(comps, cs);
  return { area, bad };
}

function candidatePlanes(node, opts) {
  const dirs = candidateDirections(opts.diagonals);
  if (node.axes) dirs.push(...node.axes.map(normalize));
  const P = opts._printer.slice().sort((a, b) => b - a);
  const planes = [];
  for (const d of dirs) {
    const [[lo, hi]] = extentsAlong(node.verts, [d]);
    const L = hi - lo;
    if (L < 1) continue;
    const offs = new Set();
    for (let k = 1; k <= opts.offsetsPerDir; k++) offs.add(lo + (L * k) / (opts.offsetsPerDir + 1));
    // "Rebanar una losa que ya quepa": cortes a la medida de la impresora desde cada extremo.
    for (const p of P) {
      if (p < L) { offs.add(lo + p * 0.98); offs.add(hi - p * 0.98); }
    }
    // Mitad exacta (equilibra piezas)
    offs.add(lo + L / 2);
    for (const off of offs) planes.push({ normal: d, offset: off });
  }
  return planes;
}

/**
 * Busca la partición. Devuelve la lista de cortes (plano + región BSP) para repetirlos sobre la malla real.
 */
export function searchPartition(manifold, userOpts = {}, onProgress = () => {}) {
  const opts = { ...DEFAULT_MODULAR_OPTS, ...userOpts, weights: { ...DEFAULT_MODULAR_OPTS.weights, ...(userOpts.weights || {}) } };
  opts._printer = opts.printer.map((p) => Math.max(1, p - opts.margin));
  opts._fragVolume = opts._printer.reduce((a, b) => a * b, 1) * 0.002;
  const diag0 = (() => { const s = boxSize(manifold.boundingBox()); return Math.hypot(...s); })();
  const clear = opts.connectorRadius + 0.2 + 1.5;

  const { manifold: proxy, tolerance } = simplifyWithTolerance(manifold, opts.proxyTris);
  opts._proxyTol = tolerance;
  const roots = decomposeAll([proxy]).map((m) => makeNode(m, [], opts));
  let beam = [{ nodes: roots, cuts: [], seam: 0, badSeams: 0 }];
  beam[0].score = scoreState(beam[0], opts);

  for (let depth = 0; depth < opts.maxCuts; depth++) {
    if (beam.every((s) => s.nodes.every((n) => n.fits))) break;
    const children = [];
    for (const state of beam) {
      if (state.nodes.every((n) => n.fits)) { children.push(state); continue; }
      // La pieza que más impresiones necesita
      const idx = state.nodes.map((n, i) => [n.cont, i]).filter(([, i]) => !state.nodes[i].fits).sort((a, b) => b[0] - a[0])[0][1];
      const node = state.nodes[idx];
      const evaluated = [];
      for (const plane of candidatePlanes(node, opts)) {
        const [pos, neg] = node.m.splitByPlane(plane.normal, plane.offset);
        if (pos.isEmpty() || neg.isEmpty()) { free(pos, neg); continue; }
        const posParts = decomposeAll([pos], opts._fragVolume * 0.01);
        const negParts = decomposeAll([neg], opts._fragVolume * 0.01);
        const hsPos = { normal: plane.normal, offset: plane.offset, sign: 1 };
        const hsNeg = { normal: plane.normal, offset: plane.offset, sign: -1 };
        const newNodes = [
          ...posParts.map((m) => makeNode(m, [...node.region, hsPos], opts)),
          ...negParts.map((m) => makeNode(m, [...node.region, hsNeg], opts)),
        ];
        const st = {
          nodes: [...state.nodes.slice(0, idx), ...newNodes, ...state.nodes.slice(idx + 1)],
          cuts: [...state.cuts, { plane, region: node.region, bbox: node.bbox }],
          seam: state.seam,
          badSeams: state.badSeams,
          _plane: plane,
        };
        st.score = scoreState(st, opts);
        st._own = newNodes; // nodos creados aquí (para liberar memoria si se descarta)
        evaluated.push(st);
      }
      // La sección del corte (costura) es más cara de medir: solo para los mejores candidatos.
      evaluated.sort((a, b) => a.score - b.score);
      const shortlist = evaluated.slice(0, opts.beamWidth * 4);
      for (const st of shortlist) {
        const sec = cutSection(node.m, st._plane, clear);
        st.seam += sec.area / (diag0 * diag0);
        st.badSeams += sec.bad;
        st.score = scoreState(st, opts);
      }
      for (const st of evaluated.slice(opts.beamWidth * 4)) for (const n of st._own) free(n.m);
      evaluated.length = shortlist.length;
      children.push(...evaluated);
    }
    children.sort((a, b) => a.score - b.score);
    // Diversidad: evitar quedarse con particiones casi idénticas
    const next = [];
    for (const c of children) {
      if (next.length >= opts.beamWidth) break;
      if (next.some((n) => Math.abs(n.score - c.score) < 1e-6 && n.nodes.length === c.nodes.length)) continue;
      next.push(c);
    }
    // Liberar los nodos de los candidatos descartados
    const keepNodes = new Set(next.flatMap((s) => s.nodes));
    for (const c of children) if (!next.includes(c)) for (const n of c._own || []) if (!keepNodes.has(n)) free(n.m);
    beam = next;
    const best = beam[0];
    onProgress(`Corte ${depth + 1}: ${best.nodes.length} piezas, ${best.nodes.filter((n) => !n.fits).length} aún no caben`);
  }

  const best = beam[0];
  const result = {
    cuts: best.cuts,
    allFit: best.nodes.every((n) => n.fits),
    estimatedPieces: best.nodes.length,
  };
  const keep = new Set();
  for (const s of beam) for (const n of s.nodes) keep.add(n.m);
  free([...keep]);
  return result;
}

/** ¿Está un punto dentro de la región BSP (intersección de semiespacios)? */
function inRegion(p, region, tol = 1e-6) {
  return region.every((h) => h.sign * (dot(h.normal, p) - h.offset) >= -tol);
}

function inBox(p, b, pad) {
  return p[0] >= b.min[0] - pad && p[0] <= b.max[0] + pad && p[1] >= b.min[1] - pad && p[1] <= b.max[1] + pad && p[2] >= b.min[2] - pad && p[2] <= b.max[2] + pad;
}

/** Centroide aproximado (centro de la caja) — basta porque las regiones BSP son convexas. */
function centroid(m) {
  return boxCenter(m.boundingBox());
}

/**
 * Repite los cortes encontrados sobre la malla completa.
 * Cada corte se aplica solo a las piezas que caen dentro de su región BSP (y cerca de la caja del nodo).
 */
export function applyPartition(manifold, cuts, minVolume = 0) {
  let pieces = decomposeAll([manifold.simplify(0)], minVolume);
  for (const cut of cuts) {
    const pad = Math.hypot(...boxSize(cut.bbox)) * 0.05 + 1;
    const next = [];
    for (const m of pieces) {
      const c = centroid(m);
      if (inRegion(c, cut.region, pad * 0.1) && inBox(c, cut.bbox, pad)) {
        const [pos, neg] = m.splitByPlane(cut.plane.normal, cut.plane.offset);
        free(m);
        next.push(...decomposeAll([pos, neg], minVolume));
      } else next.push(m);
    }
    pieces = next;
  }
  return { pieces, planes: cuts.map((c) => c.plane) };
}

/** ¿Cabe la pieza? (para mostrarlo en la interfaz) */
export function fitsPrinter(m, printer, margin = 2) {
  const { dims } = pieceDims(m);
  return estimate(dims, printer.map((p) => Math.max(1, p - margin)));
}
