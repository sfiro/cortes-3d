// Entrada/salida de archivos: leer STL/OBJ/3MF y exportar piezas a STL (ZIP) o 3MF.

import * as THREE from 'three';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';
import { OBJLoader } from 'three/examples/jsm/loaders/OBJLoader.js';
import { ThreeMFLoader } from 'three/examples/jsm/loaders/3MFLoader.js';
import { zipSync, strToU8 } from 'fflate';

/** Lee un archivo y devuelve todas sus mallas como una sola sopa de triángulos (Float32Array xyz). */
export async function readModelFile(file) {
  const ext = file.name.split('.').pop().toLowerCase();
  const buf = await file.arrayBuffer();
  let root;
  if (ext === 'stl') {
    root = new THREE.Mesh(new STLLoader().parse(buf));
  } else if (ext === 'obj') {
    root = new OBJLoader().parse(new TextDecoder().decode(buf));
  } else if (ext === '3mf') {
    root = new ThreeMFLoader().parse(buf);
  } else {
    throw new Error(`Formato no soportado: .${ext} (usa STL, OBJ o 3MF)`);
  }
  root.updateMatrixWorld(true);
  const chunks = [];
  let total = 0;
  root.traverse((o) => {
    if (!o.isMesh || !o.geometry?.attributes?.position) return;
    let g = o.geometry.index ? o.geometry.toNonIndexed() : o.geometry.clone();
    g.applyMatrix4(o.matrixWorld);
    const arr = g.attributes.position.array;
    chunks.push(arr);
    total += arr.length;
    g.dispose();
  });
  if (!total) throw new Error('El archivo no contiene triángulos.');
  const positions = new Float32Array(total);
  let off = 0;
  for (const c of chunks) { positions.set(c, off); off += c.length; }
  return positions;
}

/** STL binario de una pieza. */
export function toSTL(positions, indices, name = 'pieza') {
  const nTri = indices.length / 3;
  const buf = new ArrayBuffer(84 + nTri * 50);
  const dv = new DataView(buf);
  const header = `Cortes3D ${name}`.slice(0, 79);
  for (let i = 0; i < header.length; i++) dv.setUint8(i, header.charCodeAt(i));
  dv.setUint32(80, nTri, true);
  let o = 84;
  const v = (i) => [positions[3 * i], positions[3 * i + 1], positions[3 * i + 2]];
  for (let t = 0; t < nTri; t++) {
    const a = v(indices[3 * t]), b = v(indices[3 * t + 1]), c = v(indices[3 * t + 2]);
    const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
    const wx = c[0] - a[0], wy = c[1] - a[1], wz = c[2] - a[2];
    let nx = uy * wz - uz * wy, ny = uz * wx - ux * wz, nz = ux * wy - uy * wx;
    const l = Math.hypot(nx, ny, nz) || 1;
    for (const x of [nx / l, ny / l, nz / l, ...a, ...b, ...c]) { dv.setFloat32(o, x, true); o += 4; }
    dv.setUint16(o, 0, true); o += 2;
  }
  return new Uint8Array(buf);
}

/** Un solo archivo 3MF con cada pieza como objeto independiente (mantiene la topología cerrada). */
export function to3MF(pieces) {
  const objs = [];
  const items = [];
  pieces.forEach((p, k) => {
    const id = k + 1;
    const vs = [];
    for (let i = 0; i < p.positions.length; i += 3) {
      vs.push(`<vertex x="${p.positions[i].toFixed(4)}" y="${p.positions[i + 1].toFixed(4)}" z="${p.positions[i + 2].toFixed(4)}"/>`);
    }
    const ts = [];
    for (let i = 0; i < p.indices.length; i += 3) ts.push(`<triangle v1="${p.indices[i]}" v2="${p.indices[i + 1]}" v3="${p.indices[i + 2]}"/>`);
    objs.push(`<object id="${id}" name="${p.name}" type="model"><mesh><vertices>${vs.join('')}</vertices><triangles>${ts.join('')}</triangles></mesh></object>`);
    items.push(`<item objectid="${id}"/>`);
  });
  const model = `<?xml version="1.0" encoding="UTF-8"?>
<model unit="millimeter" xml:lang="es" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
<resources>${objs.join('\n')}</resources>
<build>${items.join('')}</build>
</model>`;
  const types = `<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/>
</Types>`;
  const rels = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/>
</Relationships>`;
  return zipSync({ '[Content_Types].xml': strToU8(types), '_rels/.rels': strToU8(rels), '3D/3dmodel.model': strToU8(model) });
}

/** ZIP con un STL por pieza y un archivo de texto con el orden de montaje. */
export function toZipSTL(pieces, assemblyText) {
  const files = {};
  for (const p of pieces) files[`${p.name}.stl`] = toSTL(p.positions, p.indices, p.name);
  if (assemblyText) files['montaje.txt'] = strToU8(assemblyText);
  return zipSync(files);
}

export function download(bytes, filename, mime = 'application/octet-stream') {
  const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
  const a = document.createElement('a');
  a.href = url; a.download = filename; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}
