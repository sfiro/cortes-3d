// Prueba el motor con un STL real: node test/try-model.mjs ruta/al/modelo.stl [pared_mm]
// (cargar + reparar, vaciar, cortar en cuadrícula 2x2x2 y comparar con el modelo sin vaciar)
import { readFileSync } from 'node:fs';
import Module from 'manifold-3d';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';
import { setWasm } from '../src/engine/context.js';
import { buildManifold } from '../src/engine/repair.js';
import { hollowModel } from '../src/engine/hollow.js';
import { gridCut } from '../src/engine/cuts.js';
import { boxSize, boxCenter } from '../src/engine/geom.js';
const w = await Module(); w.setup(); setWasm(w);
const buf = readFileSync(process.argv[2]);
const g = new STLLoader().parse(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
const pos = g.attributes.position.array;
console.log('triángulos archivo', pos.length / 9);
let t = performance.now();
const { manifold: m0, report } = buildManifold(pos, null);
const b0 = m0.boundingBox(); const c = boxCenter(b0);
const m = m0.translate([-c[0], -c[1], -b0.min[2]]);
console.log('reparado', ((performance.now()-t)/1000).toFixed(1)+'s', 'medidas', boxSize(m.boundingBox()).map(v=>v.toFixed(1)).join(' x '), 'vol', (m.volume()/1000).toFixed(0), 'cm3', 'tri', m.numTri(), 'status', m.status(), JSON.stringify(report));
t = performance.now();
const h = hollowModel(m, { wall: Number(process.argv[3] || 30) });
if (!h.shell) { console.log('demasiado delgado'); process.exit(); }
console.log('vaciado', ((performance.now()-t)/1000).toFixed(1)+'s', 'celda', h.cell.toFixed(2), 'quitado', (h.removedVolume/1000).toFixed(0), 'cm3', 'cáscara status', h.shell.status(), 'tri', h.shell.numTri(), 'vol', (h.shell.volume()/1000).toFixed(0), 'comps', h.shell.decompose().map(x=>(x.volume()/1000).toFixed(1)).join(','));
t = performance.now();
const r = gridCut([h.shell.simplify(0)], h.shell.boundingBox(), [2,2,2], [0,0,0]);
console.log('cuadrícula 2x2x2', ((performance.now()-t)/1000).toFixed(1)+'s', 'piezas', r.pieces.length, r.pieces.map(p=>p.status()+':'+(p.volume()/1000).toFixed(0)).join(' '));
// sin vaciar
const r2 = gridCut([m.simplify(0)], m.boundingBox(), [2,2,2], [0,0,0]);
console.log('sin vaciar, cuadrícula 2x2x2: piezas', r2.pieces.length);
