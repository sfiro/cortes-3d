// Vaciado (hollow): deja cada pieza como una cáscara de grosor 'wall' y elimina el relleno interior.
//
// Cómo se calcula la cavidad interior (todo lo que está a más de 'wall' mm de la superficie):
//   1. Voxelizar: la pieza se rebana en capas Z (Manifold.slice) y cada fila de la capa se rellena
//      entre los cruces con el contorno (regla par-impar). Así se sabe qué celdas están dentro.
//   2. Transformada de distancia exacta (Felzenszwalb y Huttenlocher, 2012): para cada celda interior,
//      la distancia a la celda exterior más cercana. Es separable: 3 pasadas 1D (X, Y, Z).
//   3. Manifold.levelSet extrae la superficie "distancia = wall" (marching tetrahedra) y da la cavidad
//      como un sólido cerrado.
//   4. La cavidad se resta del modelo. Si se pide, se añaden agujeros de escape.
//
// Flujo en la app: el modelo ENTERO se vacía en el paso 2 (hollowModel) y después se corta la cáscara.
// Las caras de corte quedan como anillos del grosor de la pared. En el paso 4 los conectores se
// ponen en esos anillos con un REFUERZO local (ver shellPoints / bossSolid en connectors.js): el
// resto de cada pieza sigue hueco.
//
// Resolución: la celda mide ~wall/3, limitada a un máximo de celdas por pieza para no agotar la memoria.
// El grosor real de la pared tiene un error de ± media celda (se informa en 'cell').

import { M, free } from './context.js';
import { boxSize } from './geom.js';
import { pickPoints } from './regions.js';

export const DEFAULT_HOLLOW_OPTS = {
  enabled: false,
  wall: 3,            // grosor de la pared (mm)
  maxCells: 6e6,      // celdas de vóxel máximas (6 M ≈ 30 MB de memoria)
  drainHoles: 0,      // agujeros de escape por pieza (útil en resina)
  drainDiameter: 4,   // mm
};

/** Rejilla de vóxeles: inside[i + nx*(j + ny*k)] = 1 si el centro de la celda está dentro del sólido. */
export function voxelize(m, h) {
  const b = m.boundingBox();
  const origin = [b.min[0] - h, b.min[1] - h, b.min[2] - h];
  const size = boxSize(b);
  const nx = Math.ceil(size[0] / h) + 3, ny = Math.ceil(size[1] / h) + 3, nz = Math.ceil(size[2] / h) + 3;
  const inside = new Uint8Array(nx * ny * nz);
  for (let k = 0; k < nz; k++) {
    const z = origin[2] + (k + 0.5) * h;
    if (z <= b.min[2] || z >= b.max[2]) continue;
    const cs = m.slice(z);
    const polys = cs.toPolygons();
    free(cs);
    if (!polys.length) continue;
    // Aristas del contorno de esta capa
    const edges = [];
    for (const poly of polys) for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) edges.push([poly[j], poly[i]]);
    for (let j = 0; j < ny; j++) {
      const y = origin[1] + (j + 0.5) * h;
      const xs = [];
      for (const [a, c] of edges) {
        if ((a[1] > y) !== (c[1] > y)) xs.push(a[0] + ((y - a[1]) * (c[0] - a[0])) / (c[1] - a[1]));
      }
      if (xs.length < 2) continue;
      xs.sort((p, q) => p - q);
      const row = nx * (j + ny * k);
      for (let s = 0; s + 1 < xs.length; s += 2) {
        const i0 = Math.max(0, Math.ceil((xs[s] - origin[0]) / h - 0.5));
        const i1 = Math.min(nx - 1, Math.floor((xs[s + 1] - origin[0]) / h - 0.5));
        for (let i = i0; i <= i1; i++) inside[row + i] = 1;
      }
    }
  }
  return { nx, ny, nz, origin, h, inside };
}

/** Transformada de distancia 1D (Felzenszwalb) sobre f con distancias al cuadrado. */
function edt1d(f, n, d, v, z) {
  let k = 0;
  v[0] = 0; z[0] = -Infinity; z[1] = Infinity;
  for (let q = 1; q < n; q++) {
    let s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
    while (s <= z[k]) { k--; s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]); }
    k++; v[k] = q; z[k] = s; z[k + 1] = Infinity;
  }
  k = 0;
  for (let q = 0; q < n; q++) {
    while (z[k + 1] < q) k++;
    const dq = q - v[k];
    d[q] = dq * dq + f[v[k]];
  }
}

/** Distancia (en mm) de cada celda interior a la superficie. Las celdas exteriores valen 0. */
export function distanceField({ nx, ny, nz, inside, h }) {
  const N = nx * ny * nz;
  const g = new Float32Array(N);
  const BIG = 1e20; // "infinito" finito: con Infinity real el algoritmo produce NaN
  for (let i = 0; i < N; i++) g[i] = inside[i] ? BIG : 0;
  const nmax = Math.max(nx, ny, nz);
  const f = new Float64Array(nmax), d = new Float64Array(nmax), v = new Int32Array(nmax), zz = new Float64Array(nmax + 1);
  const pass = (count, len, index) => {
    for (let c = 0; c < count; c++) {
      let any = false;
      for (let q = 0; q < len; q++) { f[q] = g[index(c, q)]; if (f[q] !== 0) any = true; }
      if (!any) continue;
      // Línea sin ninguna celda exterior: no hay de dónde medir en este eje
      let allInf = true;
      for (let q = 0; q < len; q++) if (f[q] < BIG) { allInf = false; break; }
      if (allInf) continue;
      edt1d(f, len, d, v, zz);
      for (let q = 0; q < len; q++) g[index(c, q)] = d[q];
    }
  };
  pass(ny * nz, nx, (c, q) => q + nx * c);                                   // X
  pass(nx * nz, ny, (c, q) => (c % nx) + nx * (q + ny * Math.floor(c / nx))); // Y
  pass(nx * ny, nz, (c, q) => c + nx * ny * q);                              // Z
  // De celdas al cuadrado a mm. Se resta media celda: la superficie real está entre la celda
  // interior y la exterior más cercana.
  for (let i = 0; i < N; i++) g[i] = g[i] > 0 && g[i] < BIG ? Math.max(0, Math.sqrt(g[i]) * h - h / 2) : 0;
  return g;
}

/** Cavidad interior (todo lo que está a más de 'wall' de la superficie) como Manifold, o null. */
export function innerCavity(m, wall, maxCells = DEFAULT_HOLLOW_OPTS.maxCells) {
  const s = boxSize(m.boundingBox());
  // Celda ~ wall/6 (error de la pared ±wall/12), pero sin superar maxCells ni bajar de 0,2 mm
  let h = Math.max(wall / 6, 0.2);
  const cells = (hh) => (s[0] / hh + 3) * (s[1] / hh + 3) * (s[2] / hh + 3);
  while (cells(h) > maxCells) h *= 1.15;
  // Si la celda no es bastante más fina que la pared, la cáscara puede salir con agujeros:
  // mejor no vaciar y decir qué pared mínima sí es fiable para este tamaño.
  if (h > wall / 1.5) return { cavity: null, cell: h, tooCoarse: true, minWall: Math.ceil(h * 1.5) };
  const grid = voxelize(m, h);
  const dist = distanceField(grid);
  let maxD = 0;
  for (let i = 0; i < dist.length; i++) if (dist[i] > maxD) maxD = dist[i];
  if (maxD <= wall + h) return { cavity: null, cell: h }; // pieza demasiado delgada para vaciar

  const { nx, ny, nz, origin } = grid;
  // Interpolación trilineal del campo de distancia (en mm), menos la pared => positivo dentro de la cavidad
  const sdf = (p) => {
    const fx = (p[0] - origin[0]) / h - 0.5, fy = (p[1] - origin[1]) / h - 0.5, fz = (p[2] - origin[2]) / h - 0.5;
    const i = Math.floor(fx), j = Math.floor(fy), k = Math.floor(fz);
    if (i < 0 || j < 0 || k < 0 || i >= nx - 1 || j >= ny - 1 || k >= nz - 1) return -wall;
    const tx = fx - i, ty = fy - j, tz = fz - k;
    const at = (a, b, c) => dist[(i + a) + nx * ((j + b) + ny * (k + c))];
    const c00 = at(0, 0, 0) * (1 - tx) + at(1, 0, 0) * tx, c10 = at(0, 1, 0) * (1 - tx) + at(1, 1, 0) * tx;
    const c01 = at(0, 0, 1) * (1 - tx) + at(1, 0, 1) * tx, c11 = at(0, 1, 1) * (1 - tx) + at(1, 1, 1) * tx;
    const c0 = c00 * (1 - ty) + c10 * ty, c1 = c01 * (1 - ty) + c11 * ty;
    return c0 * (1 - tz) + c1 * tz - wall;
  };
  const b = m.boundingBox();
  const raw = M().Manifold.levelSet(sdf, { min: b.min, max: b.max }, h);
  if (raw.isEmpty()) { free(raw); return { cavity: null, cell: h }; }
  // Quitar "burbujas" sueltas diminutas (aparecen en zonas justo al límite de la pared)
  const comps = raw.decompose();
  const big = Math.max(...comps.map((c) => Math.abs(c.volume())));
  const keep = comps.filter((c) => Math.abs(c.volume()) > Math.max(big * 1e-3, 8 * h * h * h));
  const merged = keep.length === 1 ? keep[0].simplify(0) : M().Manifold.union(keep);
  free(comps, raw);
  const cavity = merged.simplify(h * 0.2); // menos triángulos (la cavidad no se ve)
  free(merged);
  return { cavity, cell: h };
}

/** Cilindros para agujeros de escape verticales desde el fondo de la cavidad hasta fuera de la pieza. */
export function drainSolids(m, cavity, count, diameter) {
  const { Manifold } = M();
  const cb = cavity.boundingBox();
  const mb = m.boundingBox();
  const r = diameter / 2;
  // Se busca sitio en una capa un poco por encima del fondo de la cavidad (en el fondo mismo,
  // p. ej. en una esfera, el área es diminuta).
  const zs = cb.min[2] + Math.min(5, (cb.max[2] - cb.min[2]) / 4);
  const cs = cavity.slice(zs);
  const pts = pickPoints(cs, r * 0.6, count, r * 4);
  free(cs);
  return pts.map((p) => Manifold.cylinder(zs - mb.min[2] + 2, r, r, 32).translate([p[0], p[1], mb.min[2] - 1]));
}

/**
 * Vacía una pieza sola (sin conectores). Útil para pruebas y para el uso directo.
 * @returns { manifold, removedVolume, cell, drains, hollowed }
 */
export function hollowPiece(m, opts = {}, keep = []) {
  const o = { ...DEFAULT_HOLLOW_OPTS, ...opts };
  const { cavity, cell } = innerCavity(m, o.wall, o.maxCells);
  if (!cavity) return { manifold: m.simplify(0), removedVolume: 0, cell, drains: 0, hollowed: false };
  const { Manifold } = M();
  let cav = cavity;
  if (keep.length) {
    const k = Manifold.union(keep);
    cav = cavity.subtract(k);
    free(cavity, k);
  }
  let out = m.subtract(cav);
  let drains = 0;
  if (o.drainHoles > 0) {
    const holes = drainSolids(m, cav, o.drainHoles, o.drainDiameter);
    if (holes.length) {
      const u = Manifold.union(holes);
      const o2 = out.subtract(u);
      free(out, u, holes);
      out = o2;
      drains = holes.length;
    }
  }
  const removedVolume = Math.abs(m.volume()) - Math.abs(out.volume());
  free(cav);
  return { manifold: out, removedVolume, cell, drains, hollowed: true };
}

/**
 * Vacía el modelo entero (paso 2).
 * @returns { shell, cavity, removedVolume, cell, drains } o { shell: null } si es demasiado delgado
 *   'cavity' es la cavidad final (ya sin los agujeros de escape), para mostrarla en el visor.
 */
export function hollowModel(m, opts = {}) {
  const o = { ...DEFAULT_HOLLOW_OPTS, ...opts };
  const { cavity, cell, tooCoarse, minWall } = innerCavity(m, o.wall, o.maxCells);
  if (!cavity) return { shell: null, cell, tooCoarse, minWall };
  const { Manifold } = M();
  let shell = m.subtract(cavity);
  let drains = 0;
  if (o.drainHoles > 0) {
    const holes = drainSolids(m, cavity, o.drainHoles, o.drainDiameter);
    if (holes.length) {
      const u = Manifold.union(holes);
      const s2 = shell.subtract(u);
      free(shell, u, holes);
      shell = s2;
      drains = holes.length;
    }
  }
  return { shell, cavity, removedVolume: Math.abs(m.volume()) - Math.abs(shell.volume()), cell, drains };
}
