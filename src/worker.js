// Web Worker: ejecuta todo el cálculo geométrico fuera del hilo de la interfaz para que no se congele.
// Guarda el estado (piezas como objetos Manifold) y responde con buffers listos para dibujar.

import Module from 'manifold-3d';
import wasmUrl from 'manifold-3d/manifold.wasm?url';
import { setWasm, free } from './engine/context.js';
import { buildManifold, toBuffers, simplifyTo } from './engine/repair.js';
import { manualCut, gridCut, gridPlanes, radialCut, maxRadiusAround, mergePieces } from './engine/cuts.js';
import { uniquePlanes } from './engine/planes.js';
import { finalize } from './engine/connectors.js';
import { innerCavity, hollowModel, DEFAULT_HOLLOW_OPTS } from './engine/hollow.js';
import { packProject, unpackProject, decodeMesh } from './engine/project.js';
import { searchPartition, applyPartition, fitsPrinter } from './engine/modular.js';
import { boxCenter, boxSize, transformPlane, mat4Translate } from './engine/geom.js';

let wasm;
const state = {
  original: null,   // modelo completo reparado
  pieces: [],       // piezas actuales (Manifold[])
  planes: [],       // planos de corte usados (para conectores)
  history: [],      // pila para deshacer: { pieces, planes }
  final: null,      // resultado con conectores { pieces, extras, numbers, assembly, contacts }
  hollow: null,     // modelo vaciado: { solid (antes de vaciar), cavity, wall, removedVolume, cell, drains, view }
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
  // 'connectors' (paso 4: conectores + vaciado) solo necesita modelo: sin cortes no habrá conectores,
  // pero se puede vaciar y exportar una pieza única.
}

/** Si un corte no separó nada, se revierte (no debe contar como paso hecho). */
function ensureCutHappened(prevCount, msg) {
  if (state.pieces.length > prevCount) return;
  // Datos de diagnóstico para entender casos raros con modelos reales
  const after = state.pieces.length;
  const st = state.pieces.map((m) => m.status()).filter((x) => x !== 'NoError');
  const orig = state.history.at(-1)?.original ?? state.original;
  const d = boxSize(orig.boundingBox()).map((v) => v.toFixed(1)).join(' × ');
  const diag = `[diagnóstico: piezas ${prevCount} → ${after}; modelo ${d} mm, ${orig.numTri()} triángulos, estado ${orig.status()}` +
    `${state.hollow ? ', vaciado' : ''}${st.length ? `; errores en piezas: ${[...new Set(st)].join(', ')}` : ''}]`;
  handlers.undo();
  throw new Error(`${msg} ${diag}`);
}

/** ¿Atraviesa el plano alguna pieza actual? (su caja tiene esquinas a ambos lados) */
function anyPieceStraddles(plane, tol = 0.01) {
  return state.pieces.some((m) => {
    const b = m.boundingBox();
    let lo = Infinity, hi = -Infinity;
    for (const x of [b.min[0], b.max[0]]) for (const y of [b.min[1], b.max[1]]) for (const z of [b.min[2], b.max[2]]) {
      const d = plane.normal[0] * x + plane.normal[1] * y + plane.normal[2] * z - plane.offset;
      lo = Math.min(lo, d); hi = Math.max(hi, d);
    }
    return lo < -tol && hi > tol;
  });
}

/**
 * ¿Están ya hechos todos estos planos? (p. ej. repetir la misma cuadrícula tras "Deshacer paso 4").
 * Un plano registrado vuelve a ser útil si alguna pieza lo atraviesa (p. ej. tras unir piezas).
 */
function alreadyCut(planes) {
  return planes.length > 0 && uniquePlanes([...state.planes, ...planes]).length === uniquePlanes(state.planes).length &&
    !planes.some((pl) => anyPieceStraddles(pl));
}
const ALREADY_CUT = 'Esos cortes ya están hechos: el modelo ya tiene esas piezas. Para cortarlo de otra forma, pulsa Deshacer (o Reiniciar) y vuelve a cortar.';

const progress = (id, text) => postMessage({ id, type: 'progress', text });

function minVolume() {
  return state.original ? Math.abs(state.original.volume()) * 1e-6 : 0;
}

function pushHistory() {
  state.history.push({ pieces: state.pieces.map((m) => m.simplify(0)), planes: state.planes.slice(), original: state.original, hollow: state.hollow });
  if (state.history.length > 20) {
    const old = state.history.shift();
    free(old.pieces);
    // El modelo original de ese paso solo se libera si ya nadie lo usa
    // El modelo de ese paso solo se libera si ya nadie lo usa (ni el historial ni el vaciado actual)
    const used = (m) => m === state.original || m === state.hollow?.solid ||
      state.history.some((h) => h.original === m || h.hollow?.solid === m);
    if (!used(old.original)) free(old.original);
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

/** Malla de la cavidad para mostrarla (se guarda una vez y se envían copias). */
function cavityBuffers(m) {
  return m ? toBuffers(m) : null;
}

function describe(m, extra = {}) {
  const b = m.boundingBox();
  const f = fitsPrinter(m, state.printer, state.margin);
  return { ...toBuffers(m), volume: Math.abs(m.volume()), dims: boxSize(b), center: boxCenter(b), fits: f.fits, tris: m.numTri(), ...extra };
}

function snapshot(transfer) {
  const list = [];
  let markers = [];
  let cavity = null;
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
    // Hueco del modelo vaciado para dibujarlo. Se envían copias:
    // los buffers transferidos quedan inutilizables aquí y el snap se pide muchas veces.
    cavity: (cavity = state.hollow ? state.hollow.view : null) &&
      { positions: cavity.positions.slice(), indices: cavity.indices.slice() },
    hollow: state.hollow && { wall: state.hollow.wall, removedVolume: state.hollow.removedVolume, solidVolume: state.hollow.solidVolume, cell: state.hollow.cell, drains: state.hollow.drains },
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
    state.hollow = null;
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
    if (state.hollow) throw new Error('El modelo está vaciado: quita el vaciado para mover, rotar o escalar (la pared cambiaría de grosor).');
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
    if (opts.infinite !== false) {
      const n = opts.n, len = Math.hypot(...n) || 1, nn = n.map((x) => x / len);
      if (alreadyCut([{ normal: nn, offset: nn[0] * opts.center[0] + nn[1] * opts.center[1] + nn[2] * opts.center[2] }])) throw new Error(ALREADY_CUT);
    }
    const before = state.pieces.length;
    pushHistory();
    const r = manualCut(state.pieces, { ...opts, minVolume: minVolume() });
    state.pieces = r.pieces;
    state.planes.push(...r.planes);
    ensureCutHappened(before, 'El plano no atraviesa ninguna pieza: muévelo sobre el modelo.');
  },

  grid({ counts, offsets }) {
    requireStage('cut');
    const box = state.original.boundingBox();
    const planned = gridPlanes(box, counts, offsets);
    if (!planned.length) throw new Error('Con 1 división en cada eje no hay ningún corte: pon 2 o más en algún eje.');
    if (alreadyCut(planned)) throw new Error(ALREADY_CUT);
    const before = state.pieces.length;
    pushHistory();
    const r = gridCut(state.pieces, box, counts, offsets, { minVolume: minVolume() });
    state.pieces = r.pieces;
    state.planes.push(...r.planes);
    ensureCutHappened(before, 'La cuadrícula no corta ninguna pieza: revisa las divisiones y el desplazamiento de los planos.');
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
    // Modelo vaciado: los conectores van en la pared con refuerzos, recortados al modelo macizo
    const shell = state.hollow ? { solid: state.hollow.solid } : null;
    state.final = finalize(state.pieces, state.planes, { ...opts, shell }, (t) => progress(id, t));
    state.finalOpts = opts; // para guardarlo en el proyecto y regenerarlo igual al abrir
    return { ...state.final.stats, hollow: state.hollow && { wall: state.hollow.wall } };
  },

  /**
   * Guarda el proyecto completo como .cortes3d (ZIP). 'ui' es la configuración de la interfaz.
   * Las mallas van sin pérdida; el historial de Deshacer no se guarda.
   */
  saveProject({ ui, name, silent = false }, id) {
    if (!state.original) throw new Error('No hay nada que guardar: carga un modelo primero.');
    if (!silent) progress(id, 'Guardando proyecto…'); // el autoguardado no toca la barra de estado
    const meshes = { original: state.original };
    state.pieces.forEach((m, i) => (meshes[`piece_${i}`] = m));
    if (state.hollow) { meshes.solid = state.hollow.solid; meshes.cavity = state.hollow.cavity; }
    const json = {
      name: name || 'proyecto',
      savedAt: new Date().toISOString(),
      ui,
      state: {
        pieces: state.pieces.length,
        planes: state.planes,
        printer: state.printer,
        margin: state.margin,
        hollow: state.hollow && { wall: state.hollow.wall, removedVolume: state.hollow.removedVolume, solidVolume: state.hollow.solidVolume, cell: state.hollow.cell, drains: state.hollow.drains },
        finalOpts: state.final ? state.finalOpts : null,
      },
    };
    const bytes = packProject(json, meshes, 1);
    return { bytes, size: bytes.length };
  },

  /** Abre un .cortes3d y deja la app exactamente como estaba (el paso 4 se regenera igual). */
  openProject({ bytes }, id) {
    progress(id, 'Abriendo proyecto…');
    const { json, meshes } = unpackProject(bytes);
    const st = json.state || {};
    // Decodificar todo antes de tocar el estado: si algo falla, el proyecto actual queda intacto
    const original = decodeMesh(meshes.original);
    const pieces = [];
    for (let i = 0; i < (st.pieces || 0); i++) {
      if (!meshes[`piece_${i}`]) throw new Error(`Falta la pieza ${i + 1} en el proyecto.`);
      pieces.push(decodeMesh(meshes[`piece_${i}`]));
    }
    const hollow = st.hollow && meshes.solid && meshes.cavity
      ? { ...st.hollow, solid: decodeMesh(meshes.solid), cavity: decodeMesh(meshes.cavity) } : null;
    if (hollow) hollow.view = cavityBuffers(hollow.cavity);
    clearHistory();
    clearFinal();
    free(state.pieces, state.original, state.hollow?.solid, state.hollow?.cavity);
    state.original = original;
    state.pieces = pieces.length ? pieces : [original.simplify(0)];
    state.planes = st.planes || [];
    state.printer = st.printer || state.printer;
    state.margin = st.margin ?? state.margin;
    state.hollow = hollow;
    state.finalOpts = null;
    if (st.finalOpts) {
      progress(id, 'Regenerando conectores…');
      const shell = state.hollow ? { solid: state.hollow.solid } : null;
      state.final = finalize(state.pieces, state.planes, { ...st.finalOpts, shell }, (t) => progress(id, t));
      state.finalOpts = st.finalOpts;
    }
    return { name: json.name, savedAt: json.savedAt, ui: json.ui || {}, stats: state.final?.stats ?? null };
  },

  /**
   * Une las piezas seleccionadas en una sola (elimina el corte entre ellas). Antes del paso 4.
   * Los planos se conservan: siguen separando al resto de piezas, y entre las piezas unidas ya no
   * hay contacto, así que ahí no se pondrán conectores.
   */
  merge({ indices }) {
    requireStage('cut');
    const r = mergePieces(state.pieces, indices, { minVolume: minVolume() }); // valida antes de tocar el estado
    pushHistory();
    free(state.pieces);
    state.pieces = r.pieces;
    return { merged: r.merged, count: new Set(indices).size };
  },

  /**
   * Vacía el modelo ENTERO (paso 2). Después se corta la cáscara; en el paso 4 los conectores van en
   * la pared con refuerzos locales (las piezas siguen huecas). Solo antes de cortar, y bloquea
   * mover/rotar/escalar (cambiaría el grosor de la pared).
   */
  hollow({ wall, drainHoles = 0, drainDiameter = 4 }, id) {
    requireStage('transform');
    if (state.hollow) throw new Error('El modelo ya está vaciado. Quita el vaciado para cambiarlo.');
    progress(id, 'Vaciando el modelo…');
    const solid = state.original;
    const r = hollowModel(solid, { wall, drainHoles, drainDiameter });
    if (!r.shell && r.tooCoarse) throw new Error(`Para un modelo de este tamaño, una pared de ${wall} mm no se puede calcular con precisión (la resolución es de ${r.cell.toFixed(1)} mm). Usa una pared de al menos ${r.minWall} mm, o vacía las piezas por separado.`);
    if (!r.shell) throw new Error(`El modelo es demasiado delgado para vaciarlo con pared de ${wall} mm.`);
    pushHistory();
    state.hollow = { solid, cavity: r.cavity, wall, removedVolume: r.removedVolume, solidVolume: Math.abs(solid.volume()), cell: r.cell, drains: r.drains, view: cavityBuffers(r.cavity) };
    state.original = r.shell;
    free(state.pieces);
    state.pieces = [r.shell.simplify(0)];
    return { removedVolume: r.removedVolume, cell: r.cell, drains: r.drains };
  },

  /** Quita el vaciado: vuelve al modelo macizo (solo antes de cortar). */
  unhollow() {
    if (!state.hollow) return;
    if (state.planes.length) throw new Error('Ya hay cortes: usa Deshacer hasta antes del primer corte para quitar el vaciado.');
    pushHistory();
    state.original = state.hollow.solid;
    state.hollow = null;
    free(state.pieces);
    state.pieces = [state.original.simplify(0)];
  },

  /**
   * Vista previa del vaciado (no cambia la geometría): calcula la cavidad de cada pieza actual con
   * menos resolución que el vaciado real y devuelve su malla y los volúmenes para estimar el ahorro.
   * No tiene en cuenta los conectores (se añaden en el paso 4), así que es una estimación.
   */
  previewHollow({ wall, maxCells = DEFAULT_HOLLOW_OPTS.maxCells }, id) {
    if (!state.original) throw new Error('Carga un modelo primero.');
    if (state.hollow) throw new Error('El modelo ya está vaciado.');
    const vols = state.pieces.map((m) => Math.abs(m.volume()));
    const total = vols.reduce((a, b) => a + b, 0);
    const parts = [];
    let cavityVolume = 0, cell = 0, thin = 0, minWall = 0;
    state.pieces.forEach((m, i) => {
      if (state.pieces.length > 1) progress(id, `Vista previa del vaciado: pieza ${i + 1}/${state.pieces.length}…`);
      // Reparte el presupuesto de celdas según el tamaño de cada pieza
      const budget = Math.max(2e5, maxCells * (vols[i] / total));
      const { cavity, cell: c, tooCoarse, minWall: mw } = innerCavity(m, wall, budget);
      cell = Math.max(cell, c);
      if (tooCoarse) minWall = Math.max(minWall, mw);
      if (!cavity) { thin++; return; }
      cavityVolume += Math.abs(cavity.volume());
      parts.push(toBuffers(cavity));
      free(cavity);
    });
    // Unir las mallas de las cavidades en un solo buffer para dibujarlas
    const nV = parts.reduce((a, p) => a + p.positions.length, 0), nI = parts.reduce((a, p) => a + p.indices.length, 0);
    const positions = new Float32Array(nV), indices = new Uint32Array(nI);
    let ov = 0, oi = 0;
    for (const p of parts) {
      positions.set(p.positions, ov);
      for (let k = 0; k < p.indices.length; k++) indices[oi + k] = p.indices[k] + ov / 3;
      ov += p.positions.length; oi += p.indices.length;
    }
    return { solidVolume: total, cavityVolume, cell, thin, minWall, pieces: state.pieces.length, positions, indices };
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
    state.hollow = h.hollow;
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
    const transfer = result?.bytes instanceof Uint8Array ? [result.bytes.buffer] : [];
    // Guardar no cambia nada: no hace falta reenviar toda la geometría
    const snap = state.original && cmd !== 'saveProject' ? snapshot(transfer) : null;
    postMessage({ id, type: 'done', result, snap, ms: performance.now() - t }, transfer);
  } catch (err) {
    console.error(err);
    postMessage({ id, type: 'error', message: err?.message || String(err) });
  }
};
