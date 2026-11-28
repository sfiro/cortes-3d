// Web Worker: ejecuta todo el cálculo geométrico fuera del hilo de la interfaz para que no se congele.
// Guarda el estado (piezas como objetos Manifold) y responde con buffers listos para dibujar.

import Module from 'manifold-3d';
import wasmUrl from 'manifold-3d/manifold.wasm?url';
import { setWasm, free } from './engine/context.js';
import { buildManifold, toBuffers, simplifyTo } from './engine/repair.js';
import { manualCut, gridCut, radialCut, maxRadiusAround } from './engine/cuts.js';
import { finalize } from './engine/connectors.js';
import { searchPartition, applyPartition, fitsPrinter } from './engine/modular.js';
import { boxCenter, boxSize, transformPlane, mat4Translate } from './engine/geom.js';

let wasm;
const state = {
  original: null,   // modelo completo reparado
  pieces: [],       // piezas actuales (Manifold[])
  planes: [],       // planos de corte usados (para conectores)
  history: [],      // pila para deshacer: { pieces, planes }
  final: null,      // resultado con conectores { pieces, extras, numbers, assembly, contacts }
  printer: [220, 220, 250],
  margin: 2,
};

const ready = (async () => {
  wasm = await Module({ locateFile: () => wasmUrl });
  wasm.setup();
  setWasm(wasm);
})();

// Reglas de la secuencia (las mismas que bloquea la interfaz). Se validan también aquí para que
// ninguna llamada pueda dejar el estado inconsistente.
function requireStage(action) {
  if (!state.original) throw new Error('Carga un modelo primero.');
  if (action === 'transform' && state.planes.length) throw new Error('Solo se puede mover/rotar/escalar antes de cortar (usa Deshacer o Reiniciar).');
  if (action === 'cut' && state.final) throw new Error('Quita los conectores antes de seguir cortando.');
  if (action === 'connectors' && !state.planes.length) throw new Error('Primero corta el modelo: los conectores van en las caras de corte.');
}

/** Si un corte no separó nada, se revierte (no debe contar como paso hecho). */
function ensureCutHappened(prevCount, msg) {
  if (state.pieces.length > prevCount) return;
  handlers.undo();
  throw new Error(msg);
}

const progress = (id, text) => postMessage({ id, type: 'progress', text });

function minVolume() {
  return state.original ? Math.abs(state.original.volume()) * 1e-6 : 0;
}

function pushHistory() {
  state.history.push({ pieces: state.pieces.map((m) => m.simplify(0)), planes: state.planes.slice(), original: state.original });
  if (state.history.length > 20) {
    const old = state.history.shift();
    free(old.pieces);
    // El modelo original de ese paso solo se libera si ya nadie lo usa
    if (old.original !== state.original && !state.history.some((h) => h.original === old.original)) free(old.original);
  }
  clearFinal();
}

function clearHistory() {
  const originals = new Set(state.history.map((h) => h.original));
  originals.delete(state.original);
  state.history.forEach((h) => free(h.pieces));
  free([...originals]);
  state.history = [];
}

function clearFinal() {
  if (state.final) { free(state.final.pieces, state.final.extras.map((e) => e.manifold)); state.final = null; }
}

function describe(m, extra = {}) {
  const b = m.boundingBox();
  const f = fitsPrinter(m, state.printer, state.margin);
  return { ...toBuffers(m), volume: Math.abs(m.volume()), dims: boxSize(b), center: boxCenter(b), fits: f.fits, tris: m.numTri(), ...extra };
}

function snapshot(transfer) {
  const list = [];
  let markers = [];
  if (state.final) {
    state.final.pieces.forEach((m, i) => list.push(describe(m, { kind: 'piece', number: state.final.numbers[i], src: i })));
    list.sort((a, b) => a.number - b.number); // lista en el mismo orden que los números grabados
    // Marcadores de conectores: cada uno apunta a su pieza en la lista ya ordenada
    const pos = new Map(list.map((p, k) => [p.src, k]));
    markers = state.final.markers.map((mk) => ({ ...mk, piece: pos.get(mk.piece) }));
    state.final.extras.forEach((e, i) => list.push(describe(e.manifold, { kind: 'dowel', number: `C${i + 1}`, note: e.note })));
  } else {
    state.pieces.forEach((m, i) => list.push(describe(m, { kind: 'piece', number: i + 1 })));
  }
  for (const p of list) transfer.push(p.positions.buffer, p.indices.buffer);
  const box = state.original?.boundingBox();
  return {
    pieces: list,
    modelBox: box,
    planes: state.planes.length,
    canUndo: state.history.length > 0,
    finalized: !!state.final,
    assembly: state.final?.assembly ?? [],
    markers,
    stats: state.final?.stats ?? null,
    contacts: state.final?.contacts ?? [],
  };
}

/** Modelo de ejemplo para probar sin archivo: una figura con base, cuerpo, cabeza y brazos. */
function demoModel() {
  const { Manifold } = wasm;
  const parts = [
    Manifold.cube([220, 160, 30], true).translate([0, 0, 15]),
    Manifold.cylinder(200, 55, 35, 96).translate([0, 0, 30]),
    Manifold.sphere(55, 96).translate([0, 0, 275]),
    Manifold.cylinder(170, 16, 12, 48).rotate([0, 70, 0]).translate([10, 0, 200]),
    Manifold.cylinder(150, 16, 12, 48).rotate([0, -60, 0]).translate([-10, 0, 190]),
  ];
  const m = Manifold.union(parts);
  free(parts);
  return m;
}

const handlers = {
  async load({ positions, indices, scale = 1, maxTris = 0 }) {
    // Primero se construye el modelo nuevo; si falla, el anterior queda intacto.
    let m, report;
    if (positions) {
      ({ manifold: m, report } = buildManifold(positions, indices));
    } else {
      m = demoModel();
      report = { inputTriangles: m.numTri(), notes: ['Modelo de ejemplo generado.'] };
    }
    if (scale !== 1) { const s = m.scale(scale); free(m); m = s; }
    if (maxTris && m.numTri() > maxTris) {
      const s = simplifyTo(m, maxTris);
      report.notes = [...(report.notes || []), `Simplificado de ${m.numTri()} a ${s.numTri()} triángulos.`];
      free(m); m = s;
    }
    // Apoyar el modelo en la cama (z mínimo = 0) y centrarlo en X/Y.
    const b = m.boundingBox();
    const c = boxCenter(b);
    const placed = m.translate([-c[0], -c[1], -b.min[2]]);
    free(m);
    clearHistory();
    clearFinal();
    free(state.pieces, state.original);
    state.original = placed;
    state.pieces = [placed.simplify(0)];
    state.planes = [];
    return { report, triangles: placed.numTri(), volume: Math.abs(placed.volume()) };
  },

  /**
   * Mueve / rota / escala el modelo (y las piezas ya cortadas) con una matriz 4x4 column-major.
   * Si 'dropToBed' es true, después se apoya en la cama (z mínimo = 0).
   */
  transform({ matrix, dropToBed = false, center = false }) {
    requireStage('transform');
    pushHistory();
    let M = matrix;
    const apply = (mat) => {
      const prev = state.original;
      state.original = state.original.transform(mat);
      // El original anterior se conserva solo si el historial lo necesita (para deshacer)
      if (!state.history.some((h) => h.original === prev)) free(prev);
      const ps = state.pieces.map((p) => p.transform(mat));
      free(state.pieces);
      state.pieces = ps;
      state.planes = state.planes.map((pl) => transformPlane(pl, mat));
    };
    if (M) apply(M);
    if (dropToBed || center) {
      const b = state.original.boundingBox();
      const c = boxCenter(b);
      apply(mat4Translate([center ? -c[0] : 0, center ? -c[1] : 0, -b.min[2]]));
    }
    const d = boxSize(state.original.boundingBox());
    return { dims: d };
  },

  setPrinter({ printer, margin }) {
    state.printer = printer;
    state.margin = margin;
  },

  manual(opts) {
    requireStage('cut');
    const before = state.pieces.length;
    pushHistory();
    const r = manualCut(state.pieces, { ...opts, minVolume: minVolume() });
    state.pieces = r.pieces;
    state.planes.push(...r.planes);
    ensureCutHappened(before, 'El plano no atraviesa ninguna pieza: muévelo sobre el modelo.');
  },

  grid({ counts, offsets }) {
    requireStage('cut');
    const before = state.pieces.length;
    pushHistory();
    const box = state.original.boundingBox();
    const r = gridCut(state.pieces, box, counts, offsets, { minVolume: minVolume() });
    state.pieces = r.pieces;
    state.planes.push(...r.planes);
    ensureCutHappened(before, 'La cuadrícula no corta nada: aumenta las divisiones.');
  },

  radial({ axis, sectors, angleOffset, rings, centerOffset = [0, 0, 0] }) {
    requireStage('cut');
    const before = state.pieces.length;
    pushHistory();
    const box = state.original.boundingBox();
    const c = boxCenter(box);
    const center = [c[0] + centerOffset[0], c[1] + centerOffset[1], c[2] + centerOffset[2]];
    const r = radialCut(state.pieces, { axis, center, sectors, angleOffset, rings, maxRadius: maxRadiusAround(box, axis, center), minVolume: minVolume() });
    state.pieces = r.pieces;
    state.planes.push(...r.planes);
    ensureCutHappened(before, 'El corte radial no separó nada: aumenta los gajos o anillos.');
  },

  modular(opts, id) {
    requireStage('cut');
    const before = state.pieces.length;
    pushHistory();
    // Se busca pieza por pieza (si ya había cortes, cada pieza grande se sigue partiendo).
    const out = [];
    state.pieces.forEach((m, i) => {
      if (fitsPrinter(m, state.printer, state.margin).fits) { out.push(m); return; }
      progress(id, `Buscando cortes para la pieza ${i + 1}…`);
      const plan = searchPartition(m, { ...opts, printer: state.printer, margin: state.margin }, (t) => progress(id, t));
      progress(id, `Aplicando ${plan.cuts.length} cortes a la malla completa…`);
      const applied = applyPartition(m, plan.cuts, minVolume());
      free(m);
      out.push(...applied.pieces);
      state.planes.push(...applied.planes);
    });
    state.pieces = out;
    ensureCutHappened(before, 'Todas las piezas ya caben en la impresora: no hace falta cortar más.');
  },

  finalize(opts, id) {
    requireStage('connectors');
    clearFinal();
    state.final = finalize(state.pieces, state.planes, opts, (t) => progress(id, t));
    return state.final.stats;
  },

  unfinalize() {
    clearFinal();
  },

  undo() {
    const h = state.history.pop();
    if (!h) return;
    clearFinal();
    free(state.pieces);
    if (h.original !== state.original && !state.history.some((x) => x.original === state.original)) free(state.original);
    state.original = h.original;
    state.pieces = h.pieces;
    state.planes = h.planes;
  },

  reset() {
    if (!state.original) return;
    pushHistory();
    free(state.pieces);
    state.pieces = [state.original.simplify(0)];
    state.planes = [];
  },
};

onmessage = async (e) => {
  const { id, cmd, args } = e.data;
  try {
    await ready;
    const t = performance.now();
    const result = await handlers[cmd](args || {}, id);
    const transfer = [];
    const snap = state.original ? snapshot(transfer) : null;
    postMessage({ id, type: 'done', result, snap, ms: performance.now() - t }, transfer);
  } catch (err) {
    console.error(err);
    postMessage({ id, type: 'error', message: err?.message || String(err) });
  }
};
