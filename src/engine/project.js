// Proyecto .cortes3d: guardar y volver a abrir todo el trabajo.
//
// Un .cortes3d es un ZIP con:
//   project.json        configuración de la interfaz + estado (planos, impresora, vaciado, paso 4…)
//   meshes/<nombre>.bin  cada malla en el formato interno de Manifold (sin pérdida)
//
// ¿Por qué no STL? Un STL guarda triángulos sueltos y al reabrirlo hay que volver a "soldar" los
// vértices, lo que puede cambiar ligeramente la malla. Aquí se guardan los vértices compartidos y los
// índices tal cual, así que al abrir el proyecto las piezas son idénticas.

import { zipSync, unzipSync, strToU8, strFromU8 } from 'fflate';
import { M } from './context.js';

export const PROJECT_FORMAT = 'cortes3d';
export const PROJECT_VERSION = 1;

/** Malla de Manifold → bytes. Cabecera: [numProp, nº floats, nº índices, nº merges] (Uint32). */
export function encodeMesh(m) {
  const mesh = m.getMesh();
  const vp = mesh.vertProperties, tv = mesh.triVerts;
  const mf = mesh.mergeFromVert ?? new Uint32Array(0), mt = mesh.mergeToVert ?? new Uint32Array(0);
  const header = new Uint32Array([mesh.numProp, vp.length, tv.length, mf.length]);
  const bytes = new Uint8Array(16 + vp.length * 4 + tv.length * 4 + mf.length * 8);
  let o = 0;
  const put = (arr) => { bytes.set(new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength), o); o += arr.byteLength; };
  put(header); put(Float32Array.from(vp)); put(Uint32Array.from(tv)); put(Uint32Array.from(mf)); put(Uint32Array.from(mt));
  return bytes;
}

/** Bytes → Manifold. */
export function decodeMesh(bytes) {
  const { Manifold, Mesh } = M();
  // Copia alineada (los datos de un ZIP pueden no empezar en múltiplo de 4)
  const buf = bytes.slice().buffer;
  const [numProp, nv, nt, nm] = new Uint32Array(buf, 0, 4);
  let o = 16;
  const vertProperties = new Float32Array(buf, o, nv); o += nv * 4;
  const triVerts = new Uint32Array(buf, o, nt); o += nt * 4;
  const mergeFromVert = new Uint32Array(buf, o, nm); o += nm * 4;
  const mergeToVert = new Uint32Array(buf, o, nm);
  const mesh = new Mesh({ numProp, vertProperties, triVerts, mergeFromVert, mergeToVert });
  const m = Manifold.ofMesh(mesh);
  if (m.status() !== 'NoError') throw new Error(`Malla dañada en el proyecto (${m.status()}).`);
  return m;
}

/**
 * Empaqueta un proyecto.
 * @param json   objeto serializable (project.json)
 * @param meshes { nombre: Manifold }
 * @param level  compresión 0-9 (más alto = más pequeño y más lento)
 */
export function packProject(json, meshes, level = 3) {
  const files = { 'project.json': strToU8(JSON.stringify({ format: PROJECT_FORMAT, version: PROJECT_VERSION, ...json }, null, 1)) };
  for (const [name, m] of Object.entries(meshes)) if (m) files[`meshes/${name}.bin`] = encodeMesh(m);
  return zipSync(files, { level });
}

/** Desempaqueta un proyecto: { json, meshes: { nombre: bytes } } (las mallas se decodifican al usarlas). */
export function unpackProject(bytes) {
  let files;
  try { files = unzipSync(bytes); } catch { throw new Error('El archivo no es un proyecto de Cortes 3D válido.'); }
  if (!files['project.json']) throw new Error('El archivo no es un proyecto de Cortes 3D (falta project.json).');
  const json = JSON.parse(strFromU8(files['project.json']));
  if (json.format !== PROJECT_FORMAT) throw new Error('El archivo no es un proyecto de Cortes 3D.');
  if (json.version > PROJECT_VERSION) throw new Error('Este proyecto se guardó con una versión más nueva de la app. Actualízala para abrirlo.');
  const meshes = {};
  for (const [path, data] of Object.entries(files)) {
    const m = /^meshes\/(.+)\.bin$/.exec(path);
    if (m) meshes[m[1]] = data;
  }
  return { json, meshes };
}
