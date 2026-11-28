// Utilidades geométricas: vectores, marcos de plano, matrices (column-major como Manifold/Three), PCA.

export const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const scale = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
export const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
export const len = (a) => Math.hypot(a[0], a[1], a[2]);
export const normalize = (a) => { const l = len(a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };

/**
 * Un plano se representa como { normal: [nx,ny,nz] (unitaria), offset: d } con la ecuación n·x = d.
 * El lado "positivo" es n·x > d.
 */
export function planeFromPointNormal(point, normal) {
  const n = normalize(normal);
  return { normal: n, offset: dot(n, point) };
}

/** Base ortonormal (u, v, n) para un plano. u y v recorren el plano. Es un sistema dextrógiro. */
export function planeBasis(normal) {
  const n = normalize(normal);
  const helper = Math.abs(n[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
  const u = normalize(cross(helper, n));
  const v = cross(n, u);
  return { u, v, n };
}

/**
 * Matriz 4x4 (column-major) que lleva coordenadas locales del plano (x→u, y→v, z→n, origen en el plano)
 * a coordenadas del mundo.
 */
export function planeToWorld(plane) {
  const { u, v, n } = planeBasis(plane.normal);
  const o = scale(n, plane.offset);
  return [u[0], u[1], u[2], 0, v[0], v[1], v[2], 0, n[0], n[1], n[2], 0, o[0], o[1], o[2], 1];
}

/** Inversa de planeToWorld (es una transformación rígida: transpuesta de la rotación). */
export function worldToPlane(plane) {
  const { u, v, n } = planeBasis(plane.normal);
  const o = scale(n, plane.offset);
  return [u[0], v[0], n[0], 0, u[1], v[1], n[1], 0, u[2], v[2], n[2], 0, -dot(u, o), -dot(v, o), -dot(n, o), 1];
}

/** Convierte un punto 2D (en coordenadas del plano) a 3D del mundo. */
export function planePointToWorld(plane, p2, h = 0) {
  const { u, v, n } = planeBasis(plane.normal);
  const o = scale(n, plane.offset + h);
  return add(add(o, scale(u, p2[0])), scale(v, p2[1]));
}

/** Matriz column-major que alinea el eje Z con 'dir' y traslada a 'origin'. */
export function alignZ(dir, origin = [0, 0, 0]) {
  const { u, v, n } = planeBasis(dir);
  return [u[0], u[1], u[2], 0, v[0], v[1], v[2], 0, n[0], n[1], n[2], 0, origin[0], origin[1], origin[2], 1];
}

/** Dimensiones de una caja {min,max}. */
export function boxSize(b) {
  return [b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]];
}

export function boxCenter(b) {
  return [(b.max[0] + b.min[0]) / 2, (b.max[1] + b.min[1]) / 2, (b.max[2] + b.min[2]) / 2];
}

/** Eigen-descomposición de una matriz simétrica 3x3 (Jacobi). Devuelve vectores propios en columnas. */
export function eigenSym3(A) {
  const a = A.map((r) => r.slice());
  const V = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  for (let sweep = 0; sweep < 50; sweep++) {
    let off = Math.abs(a[0][1]) + Math.abs(a[0][2]) + Math.abs(a[1][2]);
    if (off < 1e-12) break;
    for (const [p, q] of [[0, 1], [0, 2], [1, 2]]) {
      if (Math.abs(a[p][q]) < 1e-15) continue;
      const theta = (a[q][q] - a[p][p]) / (2 * a[p][q]);
      const t = Math.sign(theta || 1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
      const c = 1 / Math.sqrt(t * t + 1);
      const s = t * c;
      for (let k = 0; k < 3; k++) {
        const akp = a[k][p], akq = a[k][q];
        a[k][p] = c * akp - s * akq;
        a[k][q] = s * akp + c * akq;
      }
      for (let k = 0; k < 3; k++) {
        const apk = a[p][k], aqk = a[q][k];
        a[p][k] = c * apk - s * aqk;
        a[q][k] = s * apk + c * aqk;
      }
      for (let k = 0; k < 3; k++) {
        const vkp = V[k][p], vkq = V[k][q];
        V[k][p] = c * vkp - s * vkq;
        V[k][q] = s * vkp + c * vkq;
      }
    }
  }
  return { values: [a[0][0], a[1][1], a[2][2]], vectors: [0, 1, 2].map((i) => [V[0][i], V[1][i], V[2][i]]) };
}

/** Ejes principales (PCA) de una nube de puntos plana Float32Array xyz. */
export function principalAxes(verts, stride = 3) {
  const n = verts.length / stride;
  let cx = 0, cy = 0, cz = 0;
  for (let i = 0; i < n; i++) { cx += verts[i * stride]; cy += verts[i * stride + 1]; cz += verts[i * stride + 2]; }
  cx /= n; cy /= n; cz /= n;
  const C = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  for (let i = 0; i < n; i++) {
    const d = [verts[i * stride] - cx, verts[i * stride + 1] - cy, verts[i * stride + 2] - cz];
    for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) C[r][c] += d[r] * d[c];
  }
  return { center: [cx, cy, cz], axes: eigenSym3(C).vectors };
}

/** Extensión de los puntos a lo largo de unos ejes dados. */
export function extentsAlong(verts, axes, stride = 3) {
  const n = verts.length / stride;
  return axes.map((a) => {
    let lo = Infinity, hi = -Infinity;
    for (let i = 0; i < n; i++) {
      const d = verts[i * stride] * a[0] + verts[i * stride + 1] * a[1] + verts[i * stride + 2] * a[2];
      if (d < lo) lo = d;
      if (d > hi) hi = d;
    }
    return [lo, hi];
  });
}

/** Punto dentro de polígonos (regla par-impar sobre todos los contornos). */
export function pointInPolygons(p, polys) {
  let inside = false;
  for (const poly of polys) {
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const [xi, yi] = poly[i], [xj, yj] = poly[j];
      if ((yi > p[1]) !== (yj > p[1]) && p[0] < ((xj - xi) * (p[1] - yi)) / (yj - yi) + xi) inside = !inside;
    }
  }
  return inside;
}

/** Distancia de un punto al borde de un conjunto de polígonos. */
export function distToPolygons(p, polys) {
  let best = Infinity;
  for (const poly of polys) {
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const a = poly[j], b = poly[i];
      const dx = b[0] - a[0], dy = b[1] - a[1];
      const l2 = dx * dx + dy * dy || 1e-12;
      let t = ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2;
      t = Math.max(0, Math.min(1, t));
      const d = Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
      if (d < best) best = d;
    }
  }
  return best;
}

/** Direcciones candidatas de corte: 3 ejes, 6 diagonales de cara y 4 diagonales de cubo. */
export function candidateDirections(withDiagonals = true) {
  const dirs = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  if (withDiagonals) {
    dirs.push([1, 1, 0], [1, -1, 0], [1, 0, 1], [1, 0, -1], [0, 1, 1], [0, 1, -1]);
    dirs.push([1, 1, 1], [1, 1, -1], [1, -1, 1], [-1, 1, 1]);
  }
  return dirs.map(normalize);
}

// ---------- Matrices 4x4 afines (column-major) ----------

/** Producto A·B de matrices 4x4 column-major. */
export function mat4Mul(A, B) {
  const C = new Array(16).fill(0);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
    let s = 0;
    for (let k = 0; k < 4; k++) s += A[k * 4 + r] * B[c * 4 + k];
    C[c * 4 + r] = s;
  }
  return C;
}

export const mat4Identity = () => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
export const mat4Translate = (t) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, t[0], t[1], t[2], 1];
export const mat4Scale = (s) => [s[0], 0, 0, 0, 0, s[1], 0, 0, 0, 0, s[2], 0, 0, 0, 0, 1];

/** Rotación de 'deg' grados alrededor del eje 'x' | 'y' | 'z'. */
export function mat4Rotate(axis, deg) {
  const a = (deg * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a);
  if (axis === 'x') return [1, 0, 0, 0, 0, c, s, 0, 0, -s, c, 0, 0, 0, 0, 1];
  if (axis === 'y') return [c, 0, -s, 0, 0, 1, 0, 0, s, 0, c, 0, 0, 0, 0, 1];
  return [c, s, 0, 0, -s, c, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
}

/** Aplica M alrededor de un pivote: T(p)·M·T(−p). */
export function aroundPivot(M, p) {
  return mat4Mul(mat4Translate(p), mat4Mul(M, mat4Translate([-p[0], -p[1], -p[2]])));
}

export function transformPoint(M, p) {
  return [
    M[0] * p[0] + M[4] * p[1] + M[8] * p[2] + M[12],
    M[1] * p[0] + M[5] * p[1] + M[9] * p[2] + M[13],
    M[2] * p[0] + M[6] * p[1] + M[10] * p[2] + M[14],
  ];
}

/**
 * Transforma un plano {normal, offset} con una matriz afín cualquiera (incluye escala no uniforme).
 * La normal se transforma con la inversa transpuesta de la parte 3x3.
 */
export function transformPlane(plane, M) {
  const a = [[M[0], M[4], M[8]], [M[1], M[5], M[9]], [M[2], M[6], M[10]]];
  const det = a[0][0] * (a[1][1] * a[2][2] - a[1][2] * a[2][1]) - a[0][1] * (a[1][0] * a[2][2] - a[1][2] * a[2][0]) + a[0][2] * (a[1][0] * a[2][1] - a[1][1] * a[2][0]);
  // cofactores = det · (A⁻¹)ᵀ ; normal' ∝ (A⁻¹)ᵀ n
  const cof = [
    [a[1][1] * a[2][2] - a[1][2] * a[2][1], a[1][2] * a[2][0] - a[1][0] * a[2][2], a[1][0] * a[2][1] - a[1][1] * a[2][0]],
    [a[0][2] * a[2][1] - a[0][1] * a[2][2], a[0][0] * a[2][2] - a[0][2] * a[2][0], a[0][1] * a[2][0] - a[0][0] * a[2][1]],
    [a[0][1] * a[1][2] - a[0][2] * a[1][1], a[0][2] * a[1][0] - a[0][0] * a[1][2], a[0][0] * a[1][1] - a[0][1] * a[1][0]],
  ];
  const n = plane.normal;
  let nn = [0, 1, 2].map((r) => cof[r][0] * n[0] + cof[r][1] * n[1] + cof[r][2] * n[2]);
  if (det < 0) nn = nn.map((x) => -x);
  nn = normalize(nn);
  const p = transformPoint(M, scale(n, plane.offset));
  return { normal: nn, offset: dot(nn, p) };
}
