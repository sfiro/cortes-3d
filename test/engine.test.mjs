// Prueba del motor en Node: node test/engine.test.mjs
import Module from 'manifold-3d';
import { setWasm, M } from '../src/engine/context.js';
import { buildManifold, toBuffers } from '../src/engine/repair.js';
import { manualCut, gridCut, radialCut, maxRadiusAround, mergePieces } from '../src/engine/cuts.js';
import { finalize } from '../src/engine/connectors.js';
import { hollowPiece, hollowModel } from '../src/engine/hollow.js';
import { packProject, unpackProject, decodeMesh } from '../src/engine/project.js';
import { searchPartition, applyPartition, fitsPrinter } from '../src/engine/modular.js';
import { boxCenter, transformPlane, mat4Mul, mat4Rotate, mat4Scale, aroundPivot } from '../src/engine/geom.js';

const wasm = await Module(); wasm.setup(); setWasm(wasm);
const { Manifold } = wasm;
let failures = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? 'OK  ' : 'FAIL'} ${name} ${extra}`); if (!cond) failures++; };
const t0 = () => performance.now();

// Modelo de prueba: "muñeco" de esfera + cilindro + caja, como sopa de triángulos (igual que un STL)
const body = Manifold.union([
  Manifold.sphere(60, 96).translate([0, 0, 200]),
  Manifold.cylinder(160, 45, 30, 96).translate([0, 0, 40]),
  Manifold.cube([200, 160, 40], true).translate([0, 0, 20]),
]);
const { positions, indices } = toBuffers(body);
const soup = new Float32Array(indices.length * 3);
indices.forEach((v, i) => soup.set(positions.subarray(3 * v, 3 * v + 3), 3 * i));

let t = t0();
const { manifold, report } = buildManifold(soup, null);
check('reconstruir desde sopa de triángulos', Math.abs(manifold.volume() - body.volume()) < 1, `vol=${manifold.volume().toFixed(0)} (${(t0() - t).toFixed(0)} ms)`);

// Agujeros + caras invertidas (como un escaneo malo)
const broken = [];
for (let f = 0; f < indices.length / 3; f++) {
  if (f % 997 === 0) continue; // quitar triángulos => agujeros
  const tri = [indices[3 * f], indices[3 * f + 1], indices[3 * f + 2]];
  if (f % 13 === 0) tri.reverse(); // invertir orientación
  broken.push(...tri);
}
const rep = buildManifold(positions, Uint32Array.from(broken));
check('reparar agujeros y orientación', rep.manifold.status() === 'NoError' && Math.abs(rep.manifold.volume() - body.volume()) / body.volume() < 0.01,
  JSON.stringify({ holes: rep.report.holesFilled, flipped: rep.report.flippedFaces }));

// Corte manual infinito
let r = manualCut([manifold.simplify(0)], { center: [0, 0, 120], n: [0, 0.3, 1], u: [1, 0, 0], infinite: true });
check('corte manual infinito', r.pieces.length === 2, `piezas=${r.pieces.length}`);

// Corte manual finito: solo la cabeza (rectángulo 150x150 a z=150)
r = manualCut([manifold.simplify(0)], { center: [0, 0, 150], n: [0, 0, 1], u: [1, 0, 0], width: 150, height: 150, infinite: false });
check('corte manual finito', r.pieces.length === 2, `piezas=${r.pieces.length}`);
let fin = finalize(r.pieces, r.planes, { type: 'pin' });
check('conectores en corte finito', fin.contacts.length === 1 && fin.contacts[0].connectors >= 1, JSON.stringify(fin.contacts));

// Cuadrícula 2x2x2
t = t0();
const box = manifold.boundingBox();
r = gridCut([manifold.simplify(0)], box, [2, 2, 2], [0, 0, 0]);
check('corte en cuadrícula 2x2x2', r.pieces.length >= 8, `piezas=${r.pieces.length} (${(t0() - t).toFixed(0)} ms)`);
t = t0();
fin = finalize(r.pieces, r.planes, { type: 'pin', labels: true });
const volBefore = r.pieces.reduce((s, m) => s + m.volume(), 0);
const volAfter = fin.pieces.reduce((s, m) => s + m.volume(), 0);
check('conectores + números en cuadrícula', fin.contacts.length >= 8 && fin.labels.length >= 6,
  `contactos=${fin.contacts.length} conectores=${fin.contacts.reduce((s, c) => s + c.connectors, 0)} etiquetas=${fin.labels.length} (${(t0() - t).toFixed(0)} ms)`);
check('volumen se conserva (pins ≈ agujeros)', Math.abs(volAfter - volBefore) / volBefore < 0.01, `${volBefore.toFixed(0)} -> ${volAfter.toFixed(0)}`);
check('todas las piezas son sólidos válidos', fin.pieces.every((m) => m.status() === 'NoError' && m.genus() >= 0 && !m.isEmpty()));
console.log('   montaje:', fin.assembly.slice(0, 4).map((s) => s.text).join(' | '), '...');

// Clavijas sueltas
fin = finalize(r.pieces, r.planes, { type: 'dowel', labels: false });
check('clavijas sueltas', fin.extras.length > 0, `clavijas=${fin.extras.length}`);

// Radial
const center = boxCenter(box);
r = radialCut([manifold.simplify(0)], { axis: 'z', center, sectors: 6, rings: 1, maxRadius: maxRadiusAround(box, 'z', center) });
check('corte radial 6 gajos + 1 anillo', r.pieces.length >= 12, `piezas=${r.pieces.length}`);
fin = finalize(r.pieces, r.planes, { type: 'pin' });
check('conectores en radial', fin.contacts.filter((c) => c.connectors > 0).length >= 6, `contactos=${fin.contacts.length}`);

// Modular automático: impresora pequeña 100x100x100
t = t0();
const printer = [100, 100, 100];
const plan = searchPartition(manifold, { printer, beamWidth: 3 }, (m) => {});
const applied = applyPartition(manifold, plan.cuts);
const fits = applied.pieces.map((m) => fitsPrinter(m, printer).fits);
check('modular: todas las piezas caben', fits.every(Boolean), `cortes=${plan.cuts.length} piezas=${applied.pieces.length} caben=${fits.filter(Boolean).length} (${(t0() - t).toFixed(0)} ms)`);
fin = finalize(applied.pieces, applied.planes, { type: 'pin' });
check('modular: conectores', fin.contacts.length >= applied.pieces.length - 1, `contactos=${fin.contacts.length}`);

// Transformar después de cortar: los planos guardados deben seguir coincidiendo con las caras
{
  const cut = gridCut([manifold.simplify(0)], manifold.boundingBox(), [2, 1, 2], [0, 0, 0]);
  const M = aroundPivot(mat4Mul(mat4Rotate('z', 30), mat4Scale([1.5, 0.8, 1.2])), [0, 0, 100]);
  const moved = cut.pieces.map((p) => p.transform(M));
  const planes = cut.planes.map((p) => transformPlane(p, M));
  const f = finalize(moved, planes, { type: 'pin' });
  const f0 = finalize(cut.pieces, cut.planes, { type: 'pin' });
  check('transformar (rotar + escala no uniforme) conserva los contactos', f.contacts.length === f0.contacts.length && f.contacts.length > 0,
    `contactos antes=${f0.contacts.length} después=${f.contacts.length}`);
}

// Vaciado (hollow)
{
  const cube = Manifold.cube([100, 100, 100], true);
  const t = performance.now();
  const h = hollowPiece(cube, { wall: 3 });
  const hits = h.manifold.rayCast([0, 0, 200], [0, 0, 0]);
  const wallTop = (hits[1].distance - hits[0].distance) * 200;
  const expectedRemoved = 94 ** 3;
  check('hollow: cubo 100 mm con pared 3 mm', Math.abs(wallTop - 3) < h.cell && Math.abs(h.removedVolume - expectedRemoved) / expectedRemoved < 0.03,
    `pared=${wallTop.toFixed(2)} mm, quitado=${(h.removedVolume / 1000).toFixed(0)} cm³ (teórico ${(expectedRemoved / 1000).toFixed(0)}) (${(performance.now() - t).toFixed(0)} ms)`);
  const thin = hollowPiece(Manifold.cube([100, 100, 4], true), { wall: 3 });
  check('hollow: pieza más delgada que 2 paredes queda maciza', !thin.hollowed);
  const drained = hollowPiece(Manifold.sphere(50, 96), { wall: 2, drainHoles: 2, drainDiameter: 4 });
  check('hollow: agujeros de escape conectan la cavidad con el exterior', drained.drains === 2 && drained.manifold.decompose().length === 1, `drenajes=${drained.drains}`);

  // Flujo real: vaciar el modelo ENTERO, cortar la cáscara y tapar las caras de corte en el paso 4
  const hm = hollowModel(manifold, { wall: 3 });
  const cutH = gridCut([hm.shell.simplify(0)], hm.shell.boundingBox(), [2, 1, 2], [0, 0, 0]);
  const noCaps = finalize(cutH.pieces, cutH.planes, { type: 'pin' });
  check('vaciado entero + cortes sin tapas: anillos sin sitio para conectores', noCaps.stats.connectors === 0 && noCaps.stats.faceTooSmall > 0,
    `conectores=${noCaps.stats.connectors}`);
  // Un corte que NO atraviesa el hueco (solo la pared del fondo) debe dejar el hueco dentro de su
  // pieza, no como "pieza" aparte (decomposeAll no debe separar el hueco cerrado)
  const bottom = manualCut([hm.shell.simplify(0)], { center: [0, 0, 1.5], n: [0, 0, 1], u: [1, 0, 0], infinite: true });
  const sumB = bottom.pieces.reduce((a, m) => a + m.volume(), 0);
  check('cortar la cáscara sin atravesar el hueco: 2 piezas y el hueco sigue dentro',
    bottom.pieces.length === 2 && bottom.pieces.every((m) => m.volume() > 0) && Math.abs(sumB - hm.shell.volume()) / hm.shell.volume() < 0.01,
    `piezas=${bottom.pieces.length} volúmenes=${bottom.pieces.map((m) => (m.volume() / 1000).toFixed(0)).join(' + ')} cm³ (cáscara ${(hm.shell.volume() / 1000).toFixed(0)})`);

  // Con el modelo macizo original como referencia, los conectores van en la pared con refuerzos
  const sh = finalize(cutH.pieces, cutH.planes, { type: 'pin', shell: { solid: manifold } });
  const shellVol = Math.abs(hm.shell.volume());
  const finalVol = sh.pieces.reduce((a, m) => a + Math.abs(m.volume()), 0);
  check('vaciado entero + refuerzos: hay conectores y las piezas siguen huecas',
    sh.stats.connectors > 0 && sh.stats.bosses === 2 * sh.stats.connectors && finalVol < shellVol * 1.1 && sh.labels.length === sh.pieces.length && sh.pieces.every((m) => m.status() === 'NoError'),
    `conectores=${sh.stats.connectors} refuerzos=${sh.stats.bosses} (+${(sh.stats.bossVolume / 1000).toFixed(1)} cm³) cáscara=${(shellVol / 1000).toFixed(0)} cm³ final=${(finalVol / 1000).toFixed(0)} cm³ macizo=${(manifold.volume() / 1000).toFixed(0)} cm³ números=${sh.labels.length}`);
  // Los refuerzos no deben asomar fuera del modelo original
  const outside = sh.pieces.reduce((a, m) => { const d = m.subtract(manifold); const v = Math.abs(d.volume()); return a + v; }, 0);
  const pinsVol = sh.stats.connectors * Math.PI * 2.5 * 2.5 * 9; // los pines sí sobresalen de su pieza (entran en la otra)
  check('los refuerzos quedan dentro del modelo original', outside < pinsVol * 1.2, `fuera=${outside.toFixed(0)} mm³ (pines ≈ ${pinsVol.toFixed(0)})`);
}

// Unir piezas: se elimina solo el corte entre las seleccionadas
{
  const runMerge = (label, base, shell) => {
    const g = gridCut([base.simplify(0)], base.boundingBox(), [2, 2, 2], [0, 0, 0]);
    const mb = base.boundingBox(); const mc = [0, 1, 2].map((k) => (mb.min[k] + mb.max[k]) / 2);
    const side = g.pieces.map((p) => { const b = p.boundingBox(); return [0, 1, 2].map((k) => Math.sign((b.min[k] + b.max[k]) / 2 - mc[k])); });
    const a = 0;
    const nb = side.findIndex((c, i) => i !== a && c[0] === side[a][0] && c[1] === side[a][1] && c[2] !== side[a][2]);
    const opp = side.findIndex((c) => c[0] !== side[a][0] && c[1] !== side[a][1] && c[2] !== side[a][2]);
    const r = mergePieces(g.pieces, [a, nb]);
    const before = g.pieces[a].volume() + g.pieces[nb].volume();
    const after = r.pieces[r.merged].volume();
    const opts = { type: 'pin', shell: shell ? { solid: manifold } : null };
    const c0 = finalize(g.pieces, g.planes, opts).stats.contacts;
    const c1 = finalize(r.pieces, g.planes, opts).stats.contacts;
    let rejected = false;
    try { mergePieces(g.pieces, [a, opp]); } catch { rejected = true; }
    check(`unir piezas (${label}): 2 vecinas → 1, mismo volumen, un contacto menos`,
      r.pieces.length === g.pieces.length - 1 && Math.abs(after - before) / before < 1e-3 && c1 === c0 - 1,
      `piezas ${g.pieces.length}→${r.pieces.length} vol ${(before / 1000).toFixed(1)}→${(after / 1000).toFixed(1)} cm³ contactos ${c0}→${c1}`);
    check(`unir piezas (${label}): rechaza piezas que no se tocan`, rejected);
  };
  runMerge('macizo', manifold, false);
  runMerge('vaciado', hollowModel(manifold, { wall: 3 }).shell, true);
}

// Proyecto .cortes3d: guardar y abrir deja las mallas idénticas
{
  const hm = hollowModel(manifold, { wall: 3 });
  const g = gridCut([hm.shell.simplify(0)], hm.shell.boundingBox(), [2, 1, 2], [0, 0, 0]);
  const meshes = { original: hm.shell, solid: manifold, cavity: hm.cavity };
  g.pieces.forEach((p, i) => (meshes[`piece_${i}`] = p));
  const zip = packProject({ name: 'test', state: { planes: g.planes } }, meshes);
  const { json, meshes: back } = unpackProject(zip);
  const same = Object.keys(meshes).every((k) => {
    const d = decodeMesh(back[k]);
    return d.numTri() === meshes[k].numTri() && Math.abs(d.volume() - meshes[k].volume()) <= 1e-6 * Math.abs(meshes[k].volume());
  });
  const planesOk = JSON.stringify(json.state.planes) === JSON.stringify(g.planes);
  let bad = false;
  try { unpackProject(new Uint8Array([1, 2, 3, 4])); } catch { bad = true; }
  check('proyecto .cortes3d: guardar y abrir deja todo idéntico', same && planesOk && bad,
    `${Object.keys(meshes).length} mallas, ${(zip.length / 1e6).toFixed(2)} MB, planos ok=${planesOk}, archivo inválido rechazado=${bad}`);
}

process.exit(failures ? 1 : 0);
