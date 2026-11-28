// Interfaz principal: conecta los controles, el visor 3D y el worker de geometría.

import { Viewer, pieceColor } from './viewer.js';
import { readModelFile, toZipSTL, to3MF, toSTL, download } from './io.js';
import { gridPlanes, maxRadiusAround } from './engine/cuts.js';
import { boxCenter, boxSize, mat4Rotate, mat4Scale, mat4Translate, aroundPivot } from './engine/geom.js';

const $ = (id) => document.getElementById(id);
const num = (id) => parseFloat($(id).value);

// ---------- Worker (llamadas tipo "promesa") ----------
const worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
let nextId = 1;
const pending = new Map();
worker.onmessage = (e) => {
  const msg = e.data;
  const p = pending.get(msg.id);
  if (!p) return;
  if (msg.type === 'progress') { setStatus(msg.text, true); return; }
  pending.delete(msg.id);
  if (msg.type === 'error') p.reject(new Error(msg.message)); else p.resolve(msg);
};
function call(cmd, args, transfer = []) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    worker.postMessage({ id, cmd, args }, transfer);
  });
}

// ---------- Estado de la interfaz ----------
const viewer = new Viewer($('viewport'));
let snap = null;        // última foto del estado del worker
let busy = false;
let tab = 'manual';
const selection = new Set();
const hidden = new Set();

function setStatus(text, spinning = false, error = false) {
  $('statusText').textContent = text;
  $('spinner').hidden = !spinning;
  $('status').classList.toggle('error', error);
}

/** Ejecuta un comando del worker con indicador de progreso y refresca la vista. */
async function run(cmd, args, label, transfer, fresh = false) {
  if (busy) return;
  busy = true;
  if (fresh) snap = null; // modelo nuevo: volver a encuadrar la cámara
  document.querySelectorAll('button').forEach((b) => (b.disabled = true));
  setStatus(label + '…', true);
  try {
    const res = await call(cmd, args, transfer);
    if (res.snap) applySnap(res.snap);
    setStatus(`${label}: listo en ${(res.ms / 1000).toFixed(1)} s` + (snap ? ` · ${snap.pieces.length} piezas` : ''));
    return res;
  } catch (err) {
    setStatus(`Error: ${err.message}`, false, true);
    throw err;
  } finally {
    busy = false;
    document.querySelectorAll('button').forEach((b) => (b.disabled = false));
    refreshButtons();
  }
}

function applySnap(s) {
  const firstLoad = !snap;
  snap = s;
  if (!s.finalized) $('connReport').innerHTML = '';
  selection.clear();
  hidden.clear();
  viewer.setModelBox(s.modelBox);
  viewer.setPieces(s.pieces);
  viewer.setMarkers(s.markers, $('showMarkers').checked);
  if (firstLoad) viewer.frame();
  renderPieces();
  renderAssembly();
  updatePreview();
  viewer.showBed($('showBed').checked, printer());
  fillSize();
}

// ---------- Secuencia de pasos ----------
// El flujo es estricto:  1 Modelo → 2 Preparar → 3 Cortar → 4 Conectores → 5 Exportar
//   · Preparar (mover/rotar/escalar) solo antes del primer corte: así los cortes y conectores se
//     calculan sobre el tamaño y orientación definitivos.
//   · Conectores solo después de cortar: se colocan en las caras de contacto entre piezas, que no
//     existen hasta cortar. Y no se puede seguir cortando con conectores puestos (un corte nuevo
//     partiría los pines): hay que "Quitar conectores" primero.
//   · Exportar solo con el paso 4 hecho (aunque sea "Sin conectores"): ahí se numeran las piezas
//     y se calcula el orden de montaje.
// Para volver atrás: Deshacer, Reiniciar o Quitar conectores.
const STAGE = { EMPTY: 0, MODEL: 1, CUT: 2, DONE: 3 };

function stage() {
  if (!snap) return STAGE.EMPTY;
  if (snap.finalized) return STAGE.DONE;
  if (snap.planes > 0) return STAGE.CUT;
  return STAGE.MODEL;
}

function lock(id, reason) {
  const el = $(id);
  el.classList.toggle('locked', !!reason);
  el.querySelector(':scope > .lockmsg').textContent = reason ? '🔒 ' + reason : '';
}

function updateSteps() {
  const st = stage();
  lock('transformBlock',
    st === STAGE.EMPTY ? 'Carga un modelo primero.' :
    st >= STAGE.CUT ? 'El modelo ya está cortado. Para moverlo, rotarlo o escalarlo usa Deshacer o Reiniciar (se pierden los cortes).' : '');
  lock('secCut',
    st === STAGE.EMPTY ? 'Carga un modelo primero.' :
    st === STAGE.DONE ? 'Ya hay conectores. Pulsa "Quitar conectores" (paso 4) para seguir cortando.' : '');
  lock('secConn',
    st === STAGE.EMPTY ? 'Carga un modelo primero.' :
    st === STAGE.MODEL ? 'Primero corta el modelo (paso 3): los conectores van en las caras de corte.' : '');
  lock('secExport',
    st < STAGE.DONE ? 'Completa el paso 4 (puedes elegir "Sin conectores"): ahí se numeran las piezas y se calcula el montaje.' : '');

  // Indicador superior: pasos hechos, actual y bloqueados
  // Por etapa: pasos completados y pasos disponibles ahora mismo
  //   EMPTY: nada hecho, disponible 1        MODEL: 1 hecho, disponibles 2 y 3
  //   CUT:   1-3 hechos, disponibles 3 y 4   DONE:  1-4 hechos, disponibles 4 y 5
  const doneUpTo = [0, 1, 3, 4][st];
  const available = [[1], [2, 3], [3, 4], [4, 5]][st];
  const curStep = available[available.length - 1];
  document.querySelectorAll('#stepper li').forEach((li, i) => {
    const n = i + 1;
    li.classList.toggle('done', n <= doneUpTo && !available.includes(n));
    li.classList.toggle('current', available.includes(n));
    li.classList.toggle('locked', n > curStep);
  });
  $('nextHint').textContent = [
    'Siguiente: carga un STL, OBJ o 3MF.',
    'Siguiente: ajusta impresora y tamaño/orientación (opcional) y luego corta.',
    'Siguiente: sigue cortando o genera los conectores.',
    'Listo para exportar. Puedes regenerar los conectores con otras opciones.',
  ][st];
  document.querySelectorAll('section[data-step]').forEach((sec) => sec.classList.toggle('current-step', +sec.dataset.step === curStep));
  $('doFinal').textContent = st === STAGE.DONE ? 'Regenerar conectores' : 'Generar conectores';

  // El gizmo del modelo no tiene sentido fuera del paso Preparar
  if (st !== STAGE.MODEL && $('tMouse').checked) { $('tMouse').checked = false; $('tMouseModes').hidden = true; viewer.enableModelGizmo(false); }
  return st;
}

/** Comprueba que una acción esté permitida en la etapa actual (por si se llama por atajo de teclado o consola). */
function allowed(action) {
  const st = stage();
  const rules = {
    transform: st === STAGE.MODEL,
    cut: st === STAGE.MODEL || st === STAGE.CUT,
    connectors: st === STAGE.CUT || st === STAGE.DONE,
    export: st === STAGE.DONE,
  };
  if (!rules[action]) {
    const msg = { transform: 'Solo se puede mover/rotar/escalar antes de cortar.', cut: 'Hay conectores puestos: pulsa "Quitar conectores" (paso 4) para seguir cortando.',
      connectors: 'Primero corta el modelo.', export: 'Genera los conectores (paso 4) antes de exportar.' }[action];
    setStatus(msg, false, true);
    if (action === 'transform') viewer.resetModelGizmo();
  }
  return rules[action];
}

function refreshButtons() {
  const st = updateSteps();
  const has = !!snap;
  ['doManual', 'doGrid', 'doRadial', 'doModular', 'doFinal', 'exZip', 'ex3mf', 'reset', 'frame', 'sApply', 'sFit', 'mvApply', 'mvBed', 'rotApply'].forEach((id) => ($(id).disabled = !has || busy));
  $('undo').disabled = !snap?.canUndo || busy;
  $('exSel').disabled = !selection.size || busy || st !== STAGE.DONE;
  $('undoFinal').hidden = st !== STAGE.DONE;
}

// ---------- Panel de piezas ----------
function fmt(v) { return v >= 100 ? v.toFixed(0) : v.toFixed(1); }

function renderPieces() {
  const box = $('pieces');
  box.innerHTML = '';
  if (!snap) return;
  const pieces = snap.pieces;
  const nFit = pieces.filter((p) => p.kind === 'piece' && p.fits).length;
  const nPieces = pieces.filter((p) => p.kind === 'piece').length;
  $('pieceCount').innerHTML = `${nPieces} · <span class="${nFit === nPieces ? 'ok' : 'no'}">${nFit} caben</span>`;
  pieces.forEach((p, i) => {
    const row = document.createElement('div');
    row.className = 'p' + (selection.has(i) ? ' sel' : '');
    const color = p.kind === 'dowel' ? '#ddd' : '#' + pieceColor(i).getHexString();
    const fit = p.kind === 'dowel' ? '' : p.fits ? '<span class="ok" title="Cabe en la impresora">✓</span>' : '<span class="no" title="No cabe en la impresora">✗</span>';
    row.innerHTML = `<span class="sw" style="background:${color}"></span><b>#${p.number}</b>
      <span class="dims">${p.dims.map(fmt).join(' × ')} mm</span>${fit}`;
    row.title = p.note || `Volumen ${(p.volume / 1000).toFixed(1)} cm³ · ${p.tris} triángulos — clic: seleccionar, doble clic: ocultar`;
    row.onclick = (e) => pick(i, e.shiftKey || e.metaKey || e.ctrlKey);
    row.ondblclick = () => { hidden.has(i) ? hidden.delete(i) : hidden.add(i); viewer.setVisible(i, !hidden.has(i)); row.style.opacity = hidden.has(i) ? 0.4 : 1; };
    box.appendChild(row);
  });
}

function renderAssembly() {
  const ol = $('assembly');
  ol.innerHTML = '';
  for (const s of snap?.assembly ?? []) {
    const li = document.createElement('li');
    li.textContent = s.text;
    ol.appendChild(li);
  }
}

function pick(i, additive) {
  if (i < 0) { if (!additive) selection.clear(); }
  else if (additive) { selection.has(i) ? selection.delete(i) : selection.add(i); }
  else { const only = selection.size === 1 && selection.has(i); selection.clear(); if (!only) selection.add(i); }
  viewer.highlight(selection);
  renderPieces();
  refreshButtons();
}
viewer.onPick = pick;

// ---------- 1. Cargar modelo ----------
async function loadFile(file) {
  if (busy) return setStatus('Espera a que termine la operación actual.', false, true);
  try {
    setStatus(`Leyendo ${file.name}…`, true);
    const positions = await readModelFile(file);
    const res = await run('load', { positions, indices: null, scale: num('units'), maxTris: num('maxTris') || 0 }, `Reparando ${file.name}`, [positions.buffer], true);
    if (res) showModelInfo(file.name, res.result);
  } catch (err) {
    setStatus(`Error al cargar ${file.name}: ${err.message}`, false, true);
  }
}

function showModelInfo(name, r) {
  const b = snap.modelBox;
  const d = boxSize(b);
  const rep = r.report || {};
  const fixes = [];
  if (rep.weldedVertices) fixes.push(`${rep.weldedVertices.toLocaleString()} vértices soldados`);
  if (rep.removedDegenerate) fixes.push(`${rep.removedDegenerate} triángulos degenerados/duplicados`);
  if (rep.flippedFaces) fixes.push(`${rep.flippedFaces} caras reorientadas`);
  if (rep.holesFilled) fixes.push(`${rep.holesFilled} agujeros tapados`);
  if (rep.removedNonManifold) fixes.push(`${rep.removedNonManifold} caras no-manifold quitadas`);
  if (rep.components > 1) fixes.push(`${rep.components} cáscaras unidas`);
  $('modelInfo').innerHTML = `<b>${name}</b>
    ${d.map(fmt).join(' × ')} mm · ${r.triangles.toLocaleString()} triángulos · ${(r.volume / 1000).toFixed(1)} cm³
    ${fixes.length ? 'Reparación: ' + fixes.join(', ') : 'Malla correcta, sin reparaciones.'}
    ${(rep.notes || []).join('\n')}`;
  viewer.resetCutPlane('z');
  setGridSliderRanges();
}

$('file').onchange = (e) => { if (e.target.files[0]) loadFile(e.target.files[0]); e.target.value = ''; };
// Arrastrar y soltar: UN solo manejador para toda la ventana (antes el recuadro y la página
// disparaban la carga dos veces y la segunda fallaba).
const drop = $('drop');
let dragDepth = 0;
window.addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; drop.classList.add('over'); document.body.classList.add('dragging'); });
window.addEventListener('dragleave', (e) => { e.preventDefault(); if (--dragDepth <= 0) { dragDepth = 0; drop.classList.remove('over'); document.body.classList.remove('dragging'); } });
window.addEventListener('dragover', (e) => { e.preventDefault(); if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'; });
window.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  drop.classList.remove('over');
  document.body.classList.remove('dragging');
  const file = [...(e.dataTransfer?.files || [])].find((f) => /\.(stl|obj|3mf)$/i.test(f.name));
  if (file) loadFile(file);
  else if (e.dataTransfer?.files?.length) setStatus('Formato no soportado: usa STL, OBJ o 3MF.', false, true);
});

$('demo').onclick = async () => {
  const res = await run('load', {}, 'Generando ejemplo', [], true);
  if (res) showModelInfo('Modelo de ejemplo', res.result);
};

// ---------- 1b. Mover · Rotar · Escalar ----------
// Todas las transformaciones se envían al worker como una matriz 4x4. Se aplican al modelo y a las
// piezas ya cortadas (y a sus planos de corte), así que se puede transformar antes o después de cortar.
function currentDims() { return snap ? boxSize(snap.modelBox) : [0, 0, 0]; }
function pivot() { return snap ? boxCenter(snap.modelBox) : [0, 0, 0]; }

function fillSize() {
  const d = currentDims();
  ['sX', 'sY', 'sZ'].forEach((id, k) => ($(id).value = +d[k].toFixed(2)));
  $('sPct').value = 100;
}

// Con "Proporcional", cambiar un eje (o el %) recalcula los otros.
['sX', 'sY', 'sZ'].forEach((id, k) => $(id).addEventListener('input', () => {
  if (!$('sLock').checked || !snap) return;
  const d = currentDims();
  const f = num(id) / d[k];
  if (!(f > 0)) return;
  ['sX', 'sY', 'sZ'].forEach((o, j) => { if (o !== id) $(o).value = +(d[j] * f).toFixed(2); });
  $('sPct').value = +(f * 100).toFixed(2);
}));
$('sPct').addEventListener('input', () => {
  if (!snap) return;
  const f = num('sPct') / 100;
  if (!(f > 0)) return;
  const d = currentDims();
  ['sX', 'sY', 'sZ'].forEach((id, k) => ($(id).value = +(d[k] * f).toFixed(2)));
});

async function transform(matrix, label, { dropToBed = $('tBed').checked, center = false } = {}) {
  if (!allowed('transform')) return;
  const res = await run('transform', { matrix, dropToBed, center }, label).catch(() => null);
  if (!res) viewer.resetModelGizmo(); // si falló, la vista vuelve a donde estaba
}

$('sApply').onclick = () => {
  const d = currentDims();
  const f = [num('sX') / d[0], num('sY') / d[1], num('sZ') / d[2]];
  if (f.some((x) => !(x > 0))) return setStatus('Tamaño no válido.', false, true);
  transform(aroundPivot(mat4Scale(f), pivot()), 'Escalando');
};
$('sFit').onclick = () => {
  // Factor uniforme para que el modelo completo quepa (permitiendo girarlo sobre cualquier eje)
  const d = currentDims().slice().sort((a, b) => b - a);
  const P = printer().map((p) => p - num('bedMargin')).sort((a, b) => b - a);
  const f = Math.min(P[0] / d[0], P[1] / d[1], P[2] / d[2]);
  transform(aroundPivot(mat4Scale([f, f, f]), pivot()), `Escalando al ${(f * 100).toFixed(1)}%`);
};
$('mvApply').onclick = () => {
  transform(mat4Translate([num('mvX'), num('mvY'), num('mvZ')]), 'Moviendo', { dropToBed: false });
  ['mvX', 'mvY', 'mvZ'].forEach((id) => ($(id).value = 0));
};
$('mvBed').onclick = () => transform(null, 'Centrando', { dropToBed: true, center: true });
// Clic en el indicador de pasos: ir a esa sección
document.querySelectorAll('#stepper li').forEach((li) => (li.onclick = () => $(li.dataset.go).scrollIntoView({ behavior: 'smooth', block: 'start' })));

document.querySelectorAll('[data-rot]').forEach((b) => (b.onclick = () => {
  const [axis, deg] = b.dataset.rot.split(',');
  transform(aroundPivot(mat4Rotate(axis, +deg), pivot()), `Rotando ${axis.toUpperCase()} ${deg}°`);
}));
$('rotApply').onclick = () => transform(aroundPivot(mat4Rotate($('rotAxis').value, num('rotDeg')), pivot()), 'Rotando');

// Con el ratón
const setModelMode = (m) => {
  viewer.enableModelGizmo(true, m);
  $('tmMove').classList.toggle('active', m === 'translate');
  $('tmRot').classList.toggle('active', m === 'rotate');
};
$('tMouse').onchange = () => {
  if ($('tMouse').checked && !allowed('transform')) { $('tMouse').checked = false; return; }
  const on = $('tMouse').checked && !!snap;
  $('tMouseModes').hidden = !on;
  viewer.enableModelGizmo(on, $('tmRot').classList.contains('active') ? 'rotate' : 'translate');
  updatePreview();
};
$('tmMove').onclick = () => setModelMode('translate');
$('tmRot').onclick = () => setModelMode('rotate');
viewer.onModelTransform = (matrix) => {
  // Al mover con el ratón no se apoya en la cama (para no deshacer lo que el usuario movió en Z);
  // al rotar sí, si está marcada la casilla.
  const rotating = $('tmRot').classList.contains('active');
  transform(matrix, rotating ? 'Rotando' : 'Moviendo', { dropToBed: rotating && $('tBed').checked });
};

// ---------- 2. Impresora ----------
function printer() { return [num('bedX'), num('bedY'), num('bedZ')]; }
async function syncPrinter() {
  await call('setPrinter', { printer: printer(), margin: num('bedMargin') }).then((r) => r.snap && applySnap(r.snap));
}
['bedX', 'bedY', 'bedZ', 'bedMargin'].forEach((id) => $(id).addEventListener('change', syncPrinter));
$('showBed').onchange = () => viewer.showBed($('showBed').checked, printer());

// ---------- 3. Cortes ----------
$('tabs').onclick = (e) => {
  const t = e.target.dataset.tab;
  if (!t) return;
  tab = t;
  document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === t));
  document.querySelectorAll('.tab').forEach((p) => (p.hidden = p.dataset.panel !== t));
  updatePreview();
};

function manualOpts() {
  return { width: num('mW'), height: num('mH'), infinite: $('mInfinite').checked };
}

function updatePreview() {
  viewer.clearPreview();
  // Con conectores ya generados no se puede seguir cortando: ocultamos las guías.
  viewer.showCutPlane(tab === 'manual' && !!snap && !snap.finalized && !viewer.modelMode, manualOpts());
  $('mSize').hidden = $('mInfinite').checked;
  if (!snap || snap.finalized) return;
  const box = snap.modelBox;
  if (tab === 'grid') {
    viewer.previewGrid(gridPlanes(box, [num('gx'), num('gy'), num('gz')], [num('ox'), num('oy'), num('oz')]));
  } else if (tab === 'radial') {
    const axis = $('rAxis').value;
    const center = boxCenter(box);
    const k = { x: 0, y: 1, z: 2 }[axis];
    viewer.previewRadial({ axis, sectors: num('rSectors'), angleOffset: num('rAngle'), rings: num('rRings'), center,
      radius: maxRadiusAround(box, axis, center) * 1.05, length: boxSize(box)[k] * 1.1 });
  }
}
['mInfinite', 'mW', 'mH', 'gx', 'gy', 'gz', 'ox', 'oy', 'oz', 'rAxis', 'rSectors', 'rAngle', 'rRings'].forEach((id) =>
  $(id).addEventListener('input', () => {
    ['ox', 'oy', 'oz'].forEach((k) => ($(k + 'v').textContent = $(k).value + ' mm'));
    updatePreview();
  }));

function setGridSliderRanges() {
  const s = boxSize(snap.modelBox);
  ['ox', 'oy', 'oz'].forEach((id, k) => {
    const half = Math.round(s[k] / 2);
    $(id).min = -half; $(id).max = half; $(id).value = 0; $(id + 'v').textContent = '0 mm';
  });
}

// Gizmo
const setMode = (m) => { viewer.setGizmoMode(m); $('gMove').classList.toggle('active', m === 'translate'); $('gRot').classList.toggle('active', m === 'rotate'); };
$('gMove').onclick = () => setMode('translate');
$('gRot').onclick = () => setMode('rotate');
$('pX').onclick = () => viewer.resetCutPlane('x');
$('pY').onclick = () => viewer.resetCutPlane('y');
$('pZ').onclick = () => viewer.resetCutPlane('z');
window.addEventListener('keydown', (e) => {
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT') return;
  if (e.key === 'w') setMode('translate');
  if (e.key === 'e') setMode('rotate');
  if ((e.ctrlKey || e.metaKey) && e.key === 'z') { e.preventDefault(); $('undo').click(); }
});

$('doManual').onclick = () => {
  if (!allowed('cut')) return;
  const only = $('mOnly').checked && selection.size ? [...selection] : null;
  run('manual', { ...viewer.cutPlaneParams(), ...manualOpts(), only }, 'Cortando');
};
$('doGrid').onclick = () => {
  if (!allowed('cut')) return;
  run('grid', { counts: [num('gx'), num('gy'), num('gz')], offsets: [num('ox'), num('oy'), num('oz')] }, 'Corte en cuadrícula');
};
$('doRadial').onclick = () => {
  if (!allowed('cut')) return;
  run('radial', { axis: $('rAxis').value, sectors: num('rSectors'), angleOffset: num('rAngle'), rings: num('rRings') }, 'Corte radial');
};
$('doModular').onclick = async () => {
  if (!allowed('cut')) return;
  await syncPrinter();
  run('modular', { beamWidth: num('beam'), maxCuts: num('maxCuts'), diagonals: $('diag').checked,
    connectorRadius: num('cR'), weights: { seam: num('seamW') } }, 'Corte modular automático');
};

// ---------- 4. Conectores ----------
function connectorOpts() {
  const c = $('cCount').value;
  return { type: $('cType').value, shape: $('cShape').value, radius: num('cR'), depth: num('cD'), tolerance: num('cTol'),
    wall: num('cWall'), count: c === 'auto' ? 'auto' : parseInt(c, 10), labels: $('cLabels').checked };
}
$('doFinal').onclick = async () => {
  if (!allowed('connectors')) return;
  const res = await run('finalize', connectorOpts(), 'Generando conectores').catch(() => null);
  if (!res) return;
  reportConnectors(res.result);
  // Separar un poco las piezas para que se vean los conectores
  if (+$('explode').value < 25) { $('explode').value = 30; viewer.setExplode(0.3); }
};
$('showMarkers').onchange = () => viewer.showMarkers($('showMarkers').checked);

/** Explica el resultado: cuántos conectores se pusieron y, si faltan, por qué y qué hacer. */
function reportConnectors(st) {
  if (!st) return;
  const o = connectorOpts();
  const lines = [`<b>${st.connectors} conector${st.connectors === 1 ? '' : 'es'}</b> en ${st.contacts} cara${st.contacts === 1 ? '' : 's'} de contacto.`];
  const tips = [];
  if (st.faceTooSmall) {
    lines.push(`${st.faceTooSmall} cara(s) demasiado pequeñas para un conector de ${2 * o.radius} mm + ${o.wall} mm de pared.`);
    tips.push('baja el radio o la pared mínima');
  }
  if (st.tooThin) {
    lines.push(`${st.tooThin} punto(s) omitidos: la pieza es demasiado delgada detrás del corte.`);
    tips.push('baja la profundidad');
  }
  const d = snap ? Math.max(...boxSize(snap.modelBox)) : 0;
  if (d && d < o.radius * 12) tips.push(`el modelo mide solo ${d.toFixed(1)} mm: ¿las unidades son correctas? (escálalo en el paso 2)`);
  if (o.type === 'none') lines.push('Tipo "Sin conectores": solo se numeraron las piezas.');
  if (tips.length) lines.push('Prueba: ' + tips.join(', ') + '.');
  $('connReport').innerHTML = lines.join('\n');
  const bad = o.type !== 'none' && st.connectors === 0;
  setStatus(bad ? 'No se pudo colocar ningún conector. Mira el detalle en el paso 4.' : `Listo: ${st.connectors} conectores. Están resaltados en dorado (pin) y rojo (agujero).`, false, bad);
}
$('undoFinal').onclick = () => run('unfinalize', {}, 'Quitando conectores');

// ---------- Barra superior ----------
$('undo').onclick = () => run('undo', {}, 'Deshacer');
$('reset').onclick = () => run('reset', {}, 'Reiniciar');
$('frame').onclick = () => viewer.frame();
// Panel de piezas plegable (en ventanas estrechas empieza plegado para no tapar el modelo)
const setPanel = (open) => { $('panelBody').hidden = !open; $('panelToggle').textContent = open ? '▾' : '▸'; };
$('panelToggle').onclick = () => setPanel($('panelBody').hidden);
setPanel(window.innerWidth > 900);
$('explode').oninput = (e) => viewer.setExplode(e.target.value / 100);

// ---------- 5. Exportar ----------
function exportList(onlySel = false) {
  return snap.pieces
    .map((p, i) => ({ ...p, i, name: p.kind === 'dowel' ? `clavija_${p.number}` : `pieza_${String(p.number).padStart(2, '0')}` }))
    .filter((p) => !onlySel || selection.has(p.i));
}
function assemblyText() {
  const lines = ['ORDEN DE MONTAJE', ''];
  (snap.assembly || []).forEach((s) => lines.push(`${s.step}. ${s.text}`));
  lines.push('', 'PIEZAS');
  exportList().forEach((p) => lines.push(`${p.name}: ${p.dims.map(fmt).join(' x ')} mm${p.kind === 'piece' ? (p.fits ? '' : '  (NO cabe en la impresora)') : ''}`));
  return lines.join('\n');
}
$('exZip').onclick = () => {
  if (!allowed('export')) return; download(toZipSTL(exportList(), assemblyText()), 'piezas_stl.zip', 'application/zip'); setStatus('ZIP descargado.'); };
$('ex3mf').onclick = () => {
  if (!allowed('export')) return; download(to3MF(exportList()), 'piezas.3mf', 'model/3mf'); setStatus('3MF descargado.'); };
$('exSel').onclick = () => {
  if (!allowed('export')) return;
  for (const p of exportList(true)) download(toSTL(p.positions, p.indices, p.name), `${p.name}.stl`, 'model/stl');
};

viewer.onPlaneChange = () => {};
if (import.meta.env.DEV) window.viewer = viewer; // para depurar desde la consola
refreshButtons();
updatePreview();
