// Benchmark con una malla tipo escaneo (forma orgánica de ~200k triángulos): node test/bench-scan.mjs
import Module from 'manifold-3d';
import { setWasm } from '../src/engine/context.js';
import { buildManifold, toBuffers } from '../src/engine/repair.js';
import { finalize } from '../src/engine/connectors.js';
import { searchPartition, applyPartition, fitsPrinter } from '../src/engine/modular.js';

const wasm = await Module(); wasm.setup(); setWasm(wasm);
const { Manifold } = wasm;
// Esfera deformada con ruido + "brazo": parecido a una escultura escaneada de ~40 cm
let blob = Manifold.union([
  Manifold.sphere(120, 640).scale([1, 0.8, 1.6]).translate([0, 0, 200]),
  Manifold.cylinder(260, 40, 25, 400).rotate([0, 60, 20]).translate([40, 0, 260]),
]).warp((v) => {
  const n = Math.sin(v[0] * 0.08) * Math.cos(v[1] * 0.07) * Math.sin(v[2] * 0.05);
  v[0] += 6 * n; v[1] += 6 * n; v[2] += 4 * n;
});
const { positions, indices } = toBuffers(blob);
const soup = new Float32Array(indices.length * 3);
indices.forEach((v, i) => soup.set(positions.subarray(3 * v, 3 * v + 3), 3 * i));
console.log('triángulos:', indices.length / 3);

let t = performance.now();
const { manifold } = buildManifold(soup, null);
console.log(`carga + reparación: ${((performance.now() - t) / 1000).toFixed(2)} s`);

t = performance.now();
const printer = (process.argv[2] || "220,220,250").split(",").map(Number);
const plan = searchPartition(manifold, { printer }, (m) => process.stdout.write('\r  ' + m.padEnd(60)));
console.log(`\nbúsqueda modular: ${((performance.now() - t) / 1000).toFixed(2)} s, ${plan.cuts.length} cortes`);
t = performance.now();
const applied = applyPartition(manifold, plan.cuts);
console.log(`aplicar cortes a malla completa: ${((performance.now() - t) / 1000).toFixed(2)} s, ${applied.pieces.length} piezas, caben: ${applied.pieces.filter((m) => fitsPrinter(m, printer).fits).length}`);
t = performance.now();
const fin = finalize(applied.pieces, applied.planes, { type: 'pin' });
console.log(`conectores + números: ${((performance.now() - t) / 1000).toFixed(2)} s, contactos ${fin.contacts.length}, conectores ${fin.contacts.reduce((s, c) => s + c.connectors, 0)}`);
