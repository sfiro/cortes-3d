// Convierte una "sopa de triángulos" (lo que entrega un STL/OBJ/3MF) en un sólido Manifold válido.
//
// Los escaneos suelen traer defectos: vértices duplicados, triángulos degenerados, agujeros,
// caras con orientación invertida, aristas compartidas por más de 2 caras y varias "cáscaras"
// que se solapan. Manifold exige un sólido cerrado y orientado, así que reparamos por pasos:
//
//   1. Soldar vértices cercanos (los STL no comparten vértices entre triángulos).
//   2. Quitar triángulos degenerados y duplicados.
//   3. Separar en componentes conexas (cada "cáscara" se repara por separado).
//   4. Por componente: eliminar caras de aristas no-manifold, orientar las caras de forma
//      coherente (BFS) y tapar los agujeros con abanicos de triángulos.
//   5. Unir todas las cáscaras con una unión booleana (resuelve solapes).

import { M, free } from './context.js';

/**
 * @param {Float32Array} positions xyz por vértice
 * @param {Uint32Array|null} indices índices de triángulos (null = no indexado)
 * @param {object} opts { weldTolerance }
 * @returns {{ manifold, report }}
 */
export function buildManifold(positions, indices, opts = {}) {
  const report = { inputTriangles: 0, weldedVertices: 0, removedDegenerate: 0, removedNonManifold: 0,
    flippedFaces: 0, holesFilled: 0, components: 0, failedComponents: 0, notes: [] };

  const tris = indices ?? Uint32Array.from({ length: positions.length / 3 }, (_, i) => i);
  report.inputTriangles = tris.length / 3;

  // --- 1. Soldar vértices ---
  let minB = [Infinity, Infinity, Infinity], maxB = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < positions.length; i += 3) {
    for (let k = 0; k < 3; k++) {
      minB[k] = Math.min(minB[k], positions[i + k]);
      maxB[k] = Math.max(maxB[k], positions[i + k]);
    }
  }
  const diag = Math.hypot(maxB[0] - minB[0], maxB[1] - minB[1], maxB[2] - minB[2]) || 1;
  const tol = opts.weldTolerance ?? diag * 1e-6;
  const key = (x, y, z) => `${Math.round(x / tol)},${Math.round(y / tol)},${Math.round(z / tol)}`;
  const map = new Map();
  const verts = [];
  const remap = new Uint32Array(positions.length / 3);
  for (let i = 0; i < positions.length / 3; i++) {
    const x = positions[3 * i], y = positions[3 * i + 1], z = positions[3 * i + 2];
    const k = key(x, y, z);
    let id = map.get(k);
    if (id === undefined) { id = verts.length / 3; map.set(k, id); verts.push(x, y, z); }
    remap[i] = id;
  }
  report.weldedVertices = positions.length / 3 - verts.length / 3;

  // --- 2. Triángulos degenerados y duplicados ---
  let faces = [];
  const seen = new Set();
  for (let t = 0; t < tris.length; t += 3) {
    const a = remap[tris[t]], b = remap[tris[t + 1]], c = remap[tris[t + 2]];
    if (a === b || b === c || a === c) { report.removedDegenerate++; continue; }
    const s = [a, b, c].sort((p, q) => p - q).join(',');
    if (seen.has(s)) { report.removedDegenerate++; continue; }
    seen.add(s);
    faces.push([a, b, c]);
  }

  // --- 3. Componentes conexas por vértices compartidos (union-find) ---
  const nV = verts.length / 3;
  const parent = new Int32Array(nV).map((_, i) => i);
  const find = (x) => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
  for (const [a, b, c] of faces) { parent[find(b)] = find(a); parent[find(c)] = find(a); }
  const groups = new Map();
  for (const f of faces) {
    const r = find(f[0]);
    if (!groups.has(r)) groups.set(r, []);
    groups.get(r).push(f);
  }
  report.components = groups.size;

  // --- 4. Reparar cada componente y 5. unir ---
  const parts = [];
  for (const g of groups.values()) {
    if (g.length < 4) { report.failedComponents++; continue; }
    const m = repairComponent(verts, g, report);
    if (m) parts.push(m); else report.failedComponents++;
  }
  if (!parts.length) throw new Error('No se pudo construir ningún sólido válido a partir del modelo.');
  if (report.failedComponents) {
    report.notes.push(`${report.failedComponents} fragmento(s) sueltos sin volumen se descartaron.`);
  }

  // Descartar cáscaras diminutas (polvo del escaneo) antes de unir.
  const vols = parts.map((p) => Math.abs(p.volume()));
  const maxVol = Math.max(...vols);
  const kept = parts.filter((p, i) => vols[i] > maxVol * 1e-5);
  free(parts.filter((p) => !kept.includes(p)));
  const manifold = kept.length === 1 ? kept[0] : M().Manifold.union(kept);
  if (kept.length > 1) free(kept);
  return { manifold, report };
}

function repairComponent(verts, faces, report) {
  const { Manifold, Mesh } = M();

  // Intento directo: si la cáscara ya es correcta no tocamos nada.
  const direct = tryBuild(verts, faces);
  if (direct) return direct;

  // a) Aristas compartidas por más de 2 caras: nos quedamos con las 2 primeras.
  const edgeKey = (a, b) => (a < b ? `${a}_${b}` : `${b}_${a}`);
  const edgeCount = new Map();
  let cleaned = [];
  for (const f of faces) {
    const ks = [edgeKey(f[0], f[1]), edgeKey(f[1], f[2]), edgeKey(f[2], f[0])];
    if (ks.some((k) => (edgeCount.get(k) ?? 0) >= 2)) { report.removedNonManifold++; continue; }
    ks.forEach((k) => edgeCount.set(k, (edgeCount.get(k) ?? 0) + 1));
    cleaned.push(f.slice());
  }

  // b) Orientación coherente con BFS: dos caras vecinas deben recorrer la arista común en sentidos opuestos.
  const edgeFaces = new Map();
  cleaned.forEach((f, i) => {
    for (let k = 0; k < 3; k++) {
      const ek = edgeKey(f[k], f[(k + 1) % 3]);
      if (!edgeFaces.has(ek)) edgeFaces.set(ek, []);
      edgeFaces.get(ek).push(i);
    }
  });
  const visited = new Uint8Array(cleaned.length);
  const hasDirected = (f, a, b) => (f[0] === a && f[1] === b) || (f[1] === a && f[2] === b) || (f[2] === a && f[0] === b);
  for (let s = 0; s < cleaned.length; s++) {
    if (visited[s]) continue;
    visited[s] = 1;
    const queue = [s];
    while (queue.length) {
      const i = queue.pop();
      const f = cleaned[i];
      for (let k = 0; k < 3; k++) {
        const a = f[k], b = f[(k + 1) % 3];
        for (const j of edgeFaces.get(edgeKey(a, b))) {
          if (j === i || visited[j]) continue;
          // El vecino debe tener la arista b->a; si tiene a->b, está invertido.
          if (hasDirected(cleaned[j], a, b)) { cleaned[j].reverse(); report.flippedFaces++; }
          visited[j] = 1;
          queue.push(j);
        }
      }
    }
  }

  // c) Tapar agujeros: buscar aristas de borde (usadas una sola vez) y cerrar cada lazo con un abanico.
  const directed = new Map(); // a -> [b] para aristas de borde (en sentido opuesto al de la cara)
  const used = new Map();
  for (const f of cleaned) for (let k = 0; k < 3; k++) {
    const ek = edgeKey(f[k], f[(k + 1) % 3]);
    used.set(ek, (used.get(ek) ?? 0) + 1);
  }
  for (const f of cleaned) for (let k = 0; k < 3; k++) {
    const a = f[k], b = f[(k + 1) % 3];
    if (used.get(edgeKey(a, b)) === 1) {
      if (!directed.has(b)) directed.set(b, []);
      directed.get(b).push(a); // el borde del parche va de b a a
    }
  }
  const newVerts = verts.slice();
  while (directed.size) {
    const start = directed.keys().next().value;
    const loop = [start];
    let cur = start;
    let guard = 0;
    while (guard++ < 1e6) {
      const nexts = directed.get(cur);
      if (!nexts || !nexts.length) break;
      const nx = nexts.pop();
      if (!nexts.length) directed.delete(cur);
      if (nx === start) break;
      loop.push(nx);
      cur = nx;
    }
    if (loop.length < 3) continue;
    // Abanico desde el centroide del lazo
    let c = [0, 0, 0];
    for (const v of loop) for (let k = 0; k < 3; k++) c[k] += verts[3 * v + k] / loop.length;
    const ci = newVerts.length / 3;
    newVerts.push(...c);
    for (let i = 0; i < loop.length; i++) cleaned.push([loop[i], loop[(i + 1) % loop.length], ci]);
    report.holesFilled++;
  }

  let m = tryBuild(newVerts, cleaned);
  if (!m) return null;
  // Si quedó "del revés" (volumen negativo) lo damos vuelta.
  if (m.volume() < 0) {
    free(m);
    m = tryBuild(newVerts, cleaned.map((f) => [f[0], f[2], f[1]]));
  }
  return m;
}

function tryBuild(verts, faces) {
  const { Manifold, Mesh } = M();
  try {
    const mesh = new Mesh({ numProp: 3, vertProperties: Float32Array.from(verts), triVerts: Uint32Array.from(faces.flat()) });
    mesh.merge();
    const m = Manifold.ofMesh(mesh);
    if (m.status() !== 'NoError' || m.isEmpty()) { free(m); return null; }
    if (m.volume() < 0) {
      free(m);
      const mesh2 = new Mesh({ numProp: 3, vertProperties: Float32Array.from(verts), triVerts: Uint32Array.from(faces.flatMap((f) => [f[0], f[2], f[1]])) });
      mesh2.merge();
      const m2 = Manifold.ofMesh(mesh2);
      return m2.status() === 'NoError' && !m2.isEmpty() ? m2 : null;
    }
    return m;
  } catch {
    return null;
  }
}

/** Extrae los buffers de un Manifold para enviarlos al visor o exportarlos. */
export function toBuffers(manifold) {
  const mesh = manifold.getMesh();
  const np = mesh.numProp;
  const n = mesh.vertProperties.length / np;
  const positions = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    positions[3 * i] = mesh.vertProperties[np * i];
    positions[3 * i + 1] = mesh.vertProperties[np * i + 1];
    positions[3 * i + 2] = mesh.vertProperties[np * i + 2];
  }
  return { positions, indices: new Uint32Array(mesh.triVerts) };
}

/**
 * Simplifica hasta quedar cerca de maxTris (para una malla "proxy" rápida).
 * Ojo: Manifold.simplify no es monótono con tolerancias muy grandes, así que probamos una
 * secuencia acotada y nos quedamos con el resultado de menos triángulos.
 * @returns {{ manifold, tolerance }} tolerancia = error máximo aproximado respecto al original
 */
export function simplifyWithTolerance(manifold, maxTris) {
  if (manifold.numTri() <= maxTris) return { manifold: manifold.simplify(0), tolerance: 0 };
  const b = manifold.boundingBox();
  const diag = Math.hypot(b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]);
  let best = null, bestTol = 0;
  for (const f of [0.001, 0.002, 0.004, 0.008, 0.016]) {
    const tol = diag * f;
    const m = manifold.simplify(tol);
    if (!best || m.numTri() < best.numTri()) { free(best); best = m; bestTol = tol; } else free(m);
    if (best.numTri() <= maxTris) break;
  }
  return { manifold: best, tolerance: bestTol };
}

export function simplifyTo(manifold, maxTris) {
  return simplifyWithTolerance(manifold, maxTris).manifold;
}
