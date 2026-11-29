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
let lastCmd = null;      // último comando del worker (para decidir si recalcular la vista previa del vaciado)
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
    lastCmd = cmd;
    if (res.snap) applySnap(res.snap);
    if (GEOMETRY_CMDS.has(cmd)) scheduleAutosave();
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
  // Hueco interior: el real (modelo vaciado) o, si aún no se aplicó, la vista previa
  showCavity();
  if (lastCmd !== 'previewHollow' && !s.hollow && $('hEnabled').checked && stage() === STAGE.MODEL) schedulePreview();
  updateHollowUI();
}

// ---------- Secuencia de pasos ----------
// El flujo es estricto:  1 Modelo → 2 Preparar → 3 Cortar → 4 Conectores → 5 Exportar
//   · Preparar (mover/rotar/escalar) solo antes del primer corte: así los cortes y conectores se
//     calculan sobre el tamaño y orientación definitivos.
//   · Conectores solo después de cortar: se colocan en las caras de contacto entre piezas, que no
//     existen hasta cortar. Y no se puede seguir cortando con conectores puestos (un corte nuevo
//     partiría los pines): hay que "Quitar conectores y vaciado" primero.
//   · Vaciado: el modelo ENTERO se vacía en el paso 2 (antes de cortar) y bloquea mover/rotar/escalar.
//     Después se corta la cáscara; en el paso 4 los conectores van en la pared con refuerzos locales.
//   · Exportar solo con el paso 4 hecho (aunque sea "Sin conectores"): ahí se numeran las piezas
//     y se calcula el orden de montaje.
// Para volver atrás: Deshacer, Reiniciar, Quitar vaciado o Deshacer paso 4.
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
  lock('hollowBlock',
    st === STAGE.EMPTY ? 'Carga un modelo primero.' :
    st >= STAGE.CUT ? 'El vaciado se decide antes de cortar. Para cambiarlo usa Deshacer hasta antes del primer corte.' : '');
  if (st === STAGE.MODEL && snap?.hollow) lock('transformBlock', 'El modelo está vaciado: pulsa "Quitar vaciado" para mover, rotar o escalar (la pared cambiaría de grosor).');
  lock('secCut',
    st === STAGE.EMPTY ? 'Carga un modelo primero.' :
    st === STAGE.DONE ? 'Ya hay conectores. Pulsa "Deshacer paso 4" para seguir cortando.' : '');
  lock('secConn',
    st === STAGE.EMPTY ? 'Carga un modelo primero.' :
    '');
  lock('secExport',
    st < STAGE.DONE ? 'Completa el paso 4 (puedes elegir "Sin conectores"): ahí se numeran las piezas y se calcula el montaje.' : '');

  // Indicador superior: pasos hechos, actual y bloqueados
  // Por etapa: pasos completados y pasos disponibles ahora mismo
  //   EMPTY: nada hecho, disponible 1        MODEL: 1 hecho, disponibles 2 y 3
  //   CUT:   1-3 hechos, disponibles 3 y 4   DONE:  1-4 hechos, disponibles 4 y 5
  const doneUpTo = [0, 1, 3, 4][st];
  const available = [[1], [2, 3, 4], [3, 4], [4, 5]][st];
  const curStep = available[st === STAGE.MODEL ? 1 : available.length - 1];
  document.querySelectorAll('#stepper li').forEach((li, i) => {
    const n = i + 1;
    li.classList.toggle('done', n <= doneUpTo && !available.includes(n));
    li.classList.toggle('current', available.includes(n));
    li.classList.toggle('locked', n > curStep);
  });
  $('nextHint').textContent = [
    'Siguiente: carga un STL, OBJ o 3MF.',
    'Siguiente: ajusta impresora y tamaño/orientación (opcional) y luego corta. Si ya cabe, puedes ir al paso 4 (vaciar).',
    'Siguiente: sigue cortando o genera los conectores.',
    'Listo para exportar. Puedes regenerar los conectores con otras opciones.',
  ][st];
  document.querySelectorAll('section[data-step]').forEach((sec) => sec.classList.toggle('current-step', +sec.dataset.step === curStep));
  $('doFinal').textContent = st === STAGE.DONE ? 'Regenerar' : 'Generar';

  // El gizmo del modelo no tiene sentido fuera del paso Preparar
  if (st !== STAGE.MODEL && $('tMouse').checked) { $('tMouse').checked = false; $('tMouseModes').hidden = true; viewer.enableModelGizmo(false); }
  return st;
}

/** Comprueba que una acción esté permitida en la etapa actual (por si se llama por atajo de teclado o consola). */
function allowed(action) {
  const st = stage();
  const rules = {
    transform: st === STAGE.MODEL && !snap?.hollow,
    cut: st === STAGE.MODEL || st === STAGE.CUT,
    connectors: st !== STAGE.EMPTY,
    export: st === STAGE.DONE,
  };
  if (!rules[action]) {
    const msg = { transform: snap?.hollow ? 'El modelo está vaciado: pulsa "Quitar vaciado" para mover, rotar o escalar.' : 'Solo se puede mover/rotar/escalar antes de cortar.', cut: 'El paso 4 está hecho: pulsa "Deshacer paso 4" para seguir cortando.',
      connectors: 'Carga un modelo primero.', export: 'Genera los conectores (paso 4) antes de exportar.' }[action];
    setStatus(msg, false, true);
    if (action === 'transform') viewer.resetModelGizmo();
  }
  return rules[action];
}

function refreshButtons() {
  const st = updateSteps();
  const has = !!snap;
  ['doManual', 'doGrid', 'doRadial', 'doModular', 'doFinal', 'exZip', 'ex3mf', 'reset', 'frame', 'sApply', 'sFit', 'mvApply', 'mvBed', 'rotApply', 'hPreview', 'hApply', 'hRemove', 'projSave'].forEach((id) => ($(id).disabled = !has || busy));
  $('undo').disabled = !snap?.canUndo || busy;
  $('exSel').disabled = !selection.size || busy || st !== STAGE.DONE;
  $('doMerge').disabled = selection.size < 2 || busy || st === STAGE.DONE || st === STAGE.EMPTY;
  $('doMerge').textContent = selection.size >= 2 ? `Unir ${selection.size} piezas seleccionadas` : 'Unir piezas seleccionadas';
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
  if (/\.cortes3d$/i.test(file.name)) return openProjectFile(file);
  try {
    setStatus(`Leyendo ${file.name}…`, true);
    const positions = await readModelFile(file);
    const res = await run('load', { positions, indices: null, scale: num('units'), maxTris: num('maxTris') || 0 }, `Reparando ${file.name}`, [positions.buffer], true);
    if (res) { projectName = file.name.replace(/\.[^.]+$/, ''); showModelInfo(file.name, res.result); }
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
  const file = [...(e.dataTransfer?.files || [])].find((f) => /\.(stl|obj|3mf|cortes3d)$/i.test(f.name));
  if (file) loadFile(file);
  else if (e.dataTransfer?.files?.length) setStatus('Formato no soportado: usa STL, OBJ, 3MF o un proyecto .cortes3d.', false, true);
});

$('demo').onclick = async () => {
  const res = await run('load', {}, 'Generando ejemplo', [], true);
  if (res) { projectName = 'ejemplo'; showModelInfo('Modelo de ejemplo', res.result); }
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

// ---------- 2b. Vaciado (se decide en el paso 2, se aplica en el paso 4) ----------
const PLA_DENSITY = 1.24; // g/cm³, para estimar el peso
let previewTimer = null;

function schedulePreview(delay = 500) {
  clearTimeout(previewTimer);
  previewTimer = setTimeout(async () => {
    if (!$('hEnabled').checked || !snap || stage() === STAGE.DONE || stage() === STAGE.EMPTY) return;
    if (busy) return schedulePreview(400); // reintenta cuando termine la operación en curso
    await runPreview();
  }, delay);
}

async function runPreview() {
  const wall = Math.max(1.2, num('hWall'));
  const res = await run('previewHollow', { wall }, 'Calculando vista previa del vaciado').catch(() => null);
  if (!res) return;
  const r = res.result;
  lastPreview = r;
  showCavity();
  const solid = r.solidVolume / 1000, cav = r.cavityVolume / 1000, hollow = solid - cav;
  const pct = solid ? (100 * cav) / solid : 0;
  $('hollowEstimate').innerHTML = r.cavityVolume
    ? `<span class="big">−${pct.toFixed(0)}% de material</span><br>
       Macizo: <b>${solid.toFixed(0)} cm³</b> (≈ ${(solid * PLA_DENSITY).toFixed(0)} g PLA)<br>
       Hueco: <b>${hollow.toFixed(0)} cm³</b> (≈ ${(hollow * PLA_DENSITY).toFixed(0)} g PLA)<br>
       Pared ${wall} mm ±${(r.cell / 2).toFixed(1)} · ${r.pieces > 1 ? `${r.pieces} piezas` : 'modelo entero'}` +
      (r.thin ? `<br>${r.thin} pieza(s) demasiado delgadas: quedarían macizas.` : '') +
      '<br><i>Estimado sin conectores (se añaden en el paso 4).</i>'
    : r.minWall ? `Para este tamaño de modelo, la pared mínima que se puede calcular con precisión es de <b>${r.minWall} mm</b>.`
    : `El modelo es demasiado delgado para vaciarlo con pared de ${wall} mm.`;
  setStatus(`Vista previa del vaciado lista: −${pct.toFixed(0)}% de material. Usa "Sección" para ver el interior.`);
}

/** Muestra el hueco: el real si el modelo está vaciado, si no la última vista previa. */
let lastPreview = null;
function showCavity() {
  const want = $('showCavities').checked && +$('explode').value === 0;
  if (snap?.hollow) viewer.setCavityPreview(want ? snap.cavity : null);
  else viewer.setCavityPreview(want && $('hEnabled').checked && stage() === STAGE.MODEL ? lastPreview : null);
}

/** Paso 2 (aplicar / quitar) y resumen del paso 4 según el estado del vaciado. */
function updateHollowUI() {
  const h = snap?.hollow;
  $('hollowNotApplied').hidden = !!h;
  $('hollowApplied').hidden = !h;
  if (h) {
    const pct = (100 * h.removedVolume) / h.solidVolume;
    const left = (h.solidVolume - h.removedVolume) / 1000;
    $('hollowAppliedInfo').innerHTML = `<span class="big">✔ Modelo vaciado: −${pct.toFixed(0)}% de material</span><br>
      Pared ${h.wall} mm ±${(h.cell / 2).toFixed(1)} · quedan <b>${left.toFixed(0)} cm³</b> (≈ ${(left * PLA_DENSITY).toFixed(0)} g PLA)` +
      (h.drains ? ` · ${h.drains} agujero(s) de escape` : '') + '<br><i>Ahora corta la cáscara en el paso 3.</i>';
  }
  $('hollowSummary').innerHTML = h
    ? `Modelo vaciado (pared ${h.wall} mm): las piezas quedan huecas. Cada conector va en la pared con un pequeño refuerzo macizo alrededor.`
    : 'Modelo macizo. <a href="#" id="goHollow">Vaciar en el paso 2</a> (antes de cortar).';
  const go = $('goHollow');
  if (go) go.onclick = (e) => { e.preventDefault(); $('hollowBlock').scrollIntoView({ behavior: 'smooth', block: 'start' }); };
}

$('hEnabled').onchange = () => {
  $('hOpts').hidden = !$('hEnabled').checked;
  if ($('hEnabled').checked) schedulePreview(0);
  else { clearTimeout(previewTimer); lastPreview = null; showCavity(); $('hollowEstimate').innerHTML = ''; }
};
$('hWall').addEventListener('change', () => schedulePreview());
$('hPreview').onclick = () => runPreview();
$('hApply').onclick = async () => {
  if (stage() !== STAGE.MODEL) return setStatus('El vaciado se aplica antes de cortar.', false, true);
  const res = await run('hollow', { wall: Math.max(1.2, num('hWall')), drainHoles: num('hDrains') || 0, drainDiameter: num('hDrainD') }, 'Vaciando el modelo').catch(() => null);
  if (res) setStatus(`Modelo vaciado (−${((100 * res.result.removedVolume) / snap.hollow.solidVolume).toFixed(0)}% de material). Ahora córtalo en el paso 3.`);
};
$('hRemove').onclick = () => run('unhollow', {}, 'Quitando el vaciado');
$('showCavities').onchange = showCavity;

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
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); saveProjectFile(); return; }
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
$('doMerge').onclick = async () => {
  if (!allowed('cut')) return;
  if (selection.size < 2) return setStatus('Selecciona al menos 2 piezas (Shift+clic).', false, true);
  const n = selection.size;
  const res = await run('merge', { indices: [...selection] }, `Uniendo ${n} piezas`).catch(() => null);
  if (!res) return;
  // Dejar seleccionada la pieza resultante
  pick(res.result.merged, false);
  setStatus(`${n} piezas unidas en una sola (pieza #${res.result.merged + 1}). El corte entre ellas ya no existe.`);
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
    wall: num('cWall'), count: c === 'auto' ? 'auto' : parseInt(c, 10), labels: $('cLabels').checked,
  };
}
$('doFinal').onclick = async () => {
  if (!allowed('connectors')) return;
  const res = await run('finalize', connectorOpts(), 'Generando conectores').catch(() => null);
  if (!res) return;
  reportConnectors(res.result);
  // Separar un poco las piezas para que se vean los conectores (si no hay hueco que mostrar,
  // que se ve con las piezas en su sitio)
  if (!snap.hollow && +$('explode').value < 25) { $('explode').value = 30; viewer.setExplode(0.3); }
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
  if (snap && snap.planes === 0 && o.type !== 'none') lines.push('El modelo no está cortado: no hay caras donde poner conectores.');
  const hs = st.hollow;
  if (hs) {
    lines.push(`<b>Modelo vaciado:</b> piezas huecas con pared de ${hs.wall} mm.` +
      (st.bosses ? ` ${st.bosses} refuerzos alrededor de los conectores (+${(st.bossVolume / 1000).toFixed(1)} cm³).` : ''));
    if (st.faceTooSmall) tips.push('en piezas huecas el conector necesita espacio junto a la pared: baja el radio o la pared mínima');
  }
  if (tips.length) lines.push('Prueba: ' + tips.join(', ') + '.');
  $('connReport').innerHTML = lines.join('\n');
  const bad = o.type !== 'none' && st.connectors === 0 && snap?.planes > 0;
  setStatus(bad ? 'No se pudo colocar ningún conector. Mira el detalle en el paso 4.'
    : st.connectors ? `Listo: ${st.connectors} conectores (dorado = pin, rojo = agujero)${hs ? '; hueco interior en naranja' : ''}.`
    : `Listo${hs ? ': hueco interior en naranja' : ''}.`, false, bad);
}
$('undoFinal').onclick = () => run('unfinalize', {}, 'Deshaciendo el paso 4');

// ---------- Barra superior ----------
$('undo').onclick = () => run('undo', {}, 'Deshacer');
$('reset').onclick = () => run('reset', {}, 'Reiniciar');
$('frame').onclick = () => viewer.frame();
// Panel de piezas plegable (en ventanas estrechas empieza plegado para no tapar el modelo)
const setPanel = (open) => { $('panelBody').hidden = !open; $('panelToggle').textContent = open ? '▾' : '▸'; };
$('panelToggle').onclick = () => setPanel($('panelBody').hidden);
setPanel(window.innerWidth > 900);
$('explode').oninput = (e) => { viewer.setExplode(e.target.value / 100); showCavity(); };
$('section').oninput = (e) => viewer.setSection(e.target.value / 100);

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
// ---------- Proyecto: guardar, abrir y autoguardado ----------
// Un proyecto .cortes3d guarda la geometría (sin pérdida, en el worker) y la configuración de la
// interfaz (aquí). El autoguardado usa IndexedDB del navegador: tras cada cambio de geometría se
// guarda el proyecto entero; al cambiar un ajuste solo se actualiza la configuración.

let projectName = 'proyecto';
const GEOMETRY_CMDS = new Set(['load', 'transform', 'hollow', 'unhollow', 'manual', 'grid', 'radial', 'modular',
  'merge', 'finalize', 'unfinalize', 'undo', 'reset', 'openProject']);

/** Configuración de la interfaz: todos los campos con id (salvo selectores de archivo) + extras. */
function collectUI() {
  const fields = {};
  document.querySelectorAll('#sidebar input[id], #sidebar select[id], #toolbar input[id]').forEach((el) => {
    if (el.type === 'file') return;
    fields[el.id] = el.type === 'checkbox' ? el.checked : el.value;
  });
  const cp = viewer.cutPlane;
  return {
    fields,
    tab,
    cutPlane: { position: cp.position.toArray(), quaternion: cp.quaternion.toArray() },
    modelInfo: $('modelInfo').innerHTML,
  };
}

function applyUI(ui) {
  if (!ui) return;
  for (const [id, v] of Object.entries(ui.fields || {})) {
    const el = $(id);
    if (!el) continue;
    if (el.type === 'checkbox') el.checked = !!v; else el.value = v;
  }
  if (ui.modelInfo) $('modelInfo').innerHTML = ui.modelInfo;
  if (ui.cutPlane) {
    viewer.cutPlane.position.fromArray(ui.cutPlane.position);
    viewer.cutPlane.quaternion.fromArray(ui.cutPlane.quaternion);
    viewer.cutPlane.updateMatrixWorld();
  }
  // Refrescar todo lo que depende de los campos
  $('hOpts').hidden = !$('hEnabled').checked;
  ['ox', 'oy', 'oz'].forEach((k) => ($(k + 'v').textContent = $(k).value + ' mm'));
  document.querySelector(`#tabs [data-tab="${ui.tab || 'manual'}"]`)?.click();
  viewer.setExplode(+$('explode').value / 100);
  viewer.setSection(+$('section').value / 100);
  viewer.showMarkers($('showMarkers').checked);
  viewer.showBed($('showBed').checked, printer());
  showCavity();
  updateHollowUI();
  updatePreview();
  refreshButtons();
}

async function saveProjectFile() {
  if (!snap) return setStatus('No hay nada que guardar: carga un modelo primero.', false, true);
  const res = await run('saveProject', { ui: collectUI(), name: projectName }, 'Guardando proyecto').catch(() => null);
  if (!res) return;
  const file = `${projectName}.cortes3d`;
  download(res.result.bytes, file, 'application/zip');
  setStatus(`Proyecto guardado: ${file} (${(res.result.size / 1e6).toFixed(1)} MB).`);
}

async function openProjectBytes(bytes, label, uiOverride) {
  const res = await run('openProject', { bytes }, label, [bytes.buffer], true).catch(() => null);
  if (!res) return false;
  projectName = res.result.name || 'proyecto';
  applyUI(uiOverride || res.result.ui);
  if (res.result.stats) reportConnectors(res.result.stats);
  viewer.frame();
  $('recoverBox').hidden = true;
  setStatus(`Proyecto "${projectName}" abierto tal como se guardó${res.result.savedAt ? ` (${new Date(res.result.savedAt).toLocaleString()})` : ''}.`);
  return true;
}

async function openProjectFile(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  await openProjectBytes(bytes, `Abriendo ${file.name}`);
}

$('projSave').onclick = saveProjectFile;
$('projOpen').onclick = () => $('projFile').click();
$('projFile').onchange = (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) openProjectFile(f); };

// --- Autoguardado (IndexedDB) ---
const DB_NAME = 'cortes3d', STORE = 'autosave', KEY = 'last';
function idb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function idbGet() {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const r = db.transaction(STORE).objectStore(STORE).get(KEY);
    r.onsuccess = () => resolve(r.result || null);
    r.onerror = () => reject(r.error);
  });
}
async function idbPut(value) {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put(value, KEY);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}
async function idbDelete() {
  const db = await idb();
  return new Promise((resolve) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).delete(KEY);
    tx.oncomplete = () => resolve();
  });
}

let autosaveTimer = null, autosaving = false, autosaveReady = false;
function scheduleAutosave(delay = 1500) {
  if (!autosaveReady) return; // hasta que se decida qué hacer con el autoguardado anterior
  clearTimeout(autosaveTimer);
  autosaveTimer = setTimeout(async () => {
    if (!snap) return;
    if (busy || autosaving) return scheduleAutosave(800);
    autosaving = true;
    try {
      // Se llama al worker sin bloquear la interfaz (los comandos se atienden en orden)
      const res = await call('saveProject', { ui: collectUI(), name: projectName, silent: true });
      await idbPut({ name: projectName, savedAt: Date.now(), bytes: res.result.bytes, ui: collectUI() });
      $('autosaveInfo').textContent = `Autoguardado ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
    } catch (err) {
      $('autosaveInfo').textContent = 'Autoguardado no disponible';
      console.warn('Autoguardado:', err);
    } finally {
      autosaving = false;
    }
  }, delay);
}

// Al cambiar un ajuste solo se actualiza la configuración guardada (barato)
let uiSaveTimer = null;
document.addEventListener('change', (e) => {
  if (!autosaveReady || !snap || !e.target.closest?.('#sidebar, #toolbar') || e.target.type === 'file') return;
  clearTimeout(uiSaveTimer);
  uiSaveTimer = setTimeout(async () => {
    try {
      const rec = await idbGet();
      if (rec) await idbPut({ ...rec, ui: collectUI() });
    } catch { /* sin autoguardado: no pasa nada */ }
  }, 800);
});

// Al abrir la app: ¿hay un proyecto autoguardado?
(async () => {
  let rec = null;
  try { rec = await idbGet(); } catch { /* IndexedDB no disponible (p. ej. modo privado) */ }
  if (!rec) { autosaveReady = true; return; }
  const when = new Date(rec.savedAt).toLocaleString();
  $('recoverText').innerHTML = `Hay un proyecto guardado automáticamente: <b>${rec.name}</b><br>${when} · ${(rec.bytes.length / 1e6).toFixed(1)} MB<br>` +
    '<span class="hint">Si cargas otro modelo sin recuperarlo, se reemplazará.</span>';
  $('recoverBox').hidden = false;
  $('recoverYes').onclick = async () => {
    autosaveReady = true;
    const ok = await openProjectBytes(new Uint8Array(rec.bytes), `Recuperando "${rec.name}"`, rec.ui);
    if (!ok) $('recoverBox').hidden = false;
  };
  $('recoverNo').onclick = async () => {
    await idbDelete().catch(() => {});
    $('recoverBox').hidden = true;
    autosaveReady = true;
    setStatus('Autoguardado anterior descartado.');
  };
  // Si el usuario empieza otro trabajo sin decidir, el nuevo trabajo pasa a autoguardarse
  const startFresh = () => { autosaveReady = true; $('recoverBox').hidden = true; };
  $('demo').addEventListener('click', startFresh, { once: true });
  $('file').addEventListener('change', startFresh, { once: true });
  window.addEventListener('drop', startFresh, { once: true });
})();

refreshButtons();
updatePreview();
updateHollowUI();
