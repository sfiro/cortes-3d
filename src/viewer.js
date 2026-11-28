// Visor 3D con Three.js. Convención de impresión 3D: el eje Z apunta hacia arriba y la cama es el plano XY.

import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { TransformControls } from 'three/examples/jsm/controls/TransformControls.js';
import { toCreasedNormals } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { alignZ } from './engine/geom.js';

THREE.Object3D.DEFAULT_UP.set(0, 0, 1);

export function pieceColor(i) {
  // Colores bien separados usando el ángulo áureo (como las piezas de colores de LuBan)
  const c = new THREE.Color();
  c.setHSL(((i * 0.61803398875) % 1 + 1) % 1, 0.72, 0.56);
  return c;
}

export class Viewer {
  constructor(container) {
    this.container = container;
    this.renderer = new THREE.WebGLRenderer({ antialias: true });
    this.renderer.setPixelRatio(window.devicePixelRatio);
    this.renderer.localClippingEnabled = true;
    // Vista de sección: recorta todo lo que está por encima de una altura (para ver el vaciado)
    this.sectionPlane = new THREE.Plane(new THREE.Vector3(0, 0, -1), 1e9);
    container.appendChild(this.renderer.domElement);

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x15171c);
    this.camera = new THREE.PerspectiveCamera(40, 1, 1, 100000);
    this.camera.position.set(500, -700, 450);

    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x333344, 1.6));
    const key = new THREE.DirectionalLight(0xffffff, 1.6);
    key.position.set(1, -1.5, 2);
    this.camera.add(key); // la luz principal sigue a la cámara
    this.scene.add(this.camera);

    this.grid = new THREE.GridHelper(1000, 50, 0x3a3f4b, 0x262a33);
    this.grid.rotation.x = Math.PI / 2;
    this.scene.add(this.grid);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;

    this.piecesGroup = new THREE.Group();
    this.previewGroup = new THREE.Group();
    this.bedGroup = new THREE.Group();
    this.scene.add(this.piecesGroup, this.previewGroup, this.bedGroup);

    // Plano de corte manual controlado con un gizmo (mover / rotar)
    this.cutPlane = new THREE.Group();
    const planeMat = new THREE.MeshBasicMaterial({ color: 0x29d3c6, transparent: true, opacity: 0.28, side: THREE.DoubleSide, depthWrite: false });
    this.cutPlaneMesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), planeMat);
    this.cutPlaneEdges = new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.PlaneGeometry(1, 1)), new THREE.LineBasicMaterial({ color: 0x29d3c6 }));
    this.cutPlaneArrow = new THREE.ArrowHelper(new THREE.Vector3(0, 0, 1), new THREE.Vector3(), 40, 0xffc531, 12, 8);
    this.cutPlane.add(this.cutPlaneMesh, this.cutPlaneEdges, this.cutPlaneArrow);
    this.cutPlane.visible = false;
    this.scene.add(this.cutPlane);

    this.gizmo = new TransformControls(this.camera, this.renderer.domElement);
    this.gizmo.setSize(0.9);
    this.gizmo.addEventListener('dragging-changed', (e) => { this.controls.enabled = !e.value; this.draggingGizmo = e.value; });
    this.gizmo.addEventListener('objectChange', () => this.onPlaneChange?.());
    this.gizmoHelper = this.gizmo.getHelper ? this.gizmo.getHelper() : this.gizmo;
    this.scene.add(this.gizmoHelper);

    // Gizmo para mover / rotar el modelo entero con el ratón. Mientras se arrastra, solo se mueve
    // la vista (piecesGroup); al soltar se envía la matriz al worker, que transforma la geometría real.
    this.modelPivot = new THREE.Object3D();
    this.scene.add(this.modelPivot);
    this.modelGizmo = new TransformControls(this.camera, this.renderer.domElement);
    this.modelGizmo.setSize(1.1);
    this.modelGizmoHelper = this.modelGizmo.getHelper ? this.modelGizmo.getHelper() : this.modelGizmo;
    this.modelGizmoHelper.visible = false;
    this.scene.add(this.modelGizmoHelper);
    this.piecesGroup.matrixAutoUpdate = false;
    this._pivotStart = new THREE.Matrix4();
    this.modelGizmo.addEventListener('dragging-changed', (e) => {
      this.controls.enabled = !e.value;
      this.draggingGizmo = e.value;
      if (e.value) {
        this.modelPivot.updateMatrix();
        this._pivotStart.copy(this.modelPivot.matrix);
      } else {
        const delta = this._modelDelta();
        const isIdentity = delta.elements.every((v, i) => Math.abs(v - new THREE.Matrix4().elements[i]) < 1e-9);
        if (!isIdentity) this.onModelTransform?.(Array.from(delta.elements));
      }
    });
    this.modelGizmo.addEventListener('objectChange', () => {
      this.piecesGroup.matrix.copy(this._modelDelta());
      this.piecesGroup.matrixWorldNeedsUpdate = true;
    });

    this.meshes = [];
    this.selected = new Set();
    this.explode = 0;
    this.modelCenter = new THREE.Vector3();
    this.raycaster = new THREE.Raycaster();

    this.renderer.domElement.addEventListener('pointerdown', (e) => { this._down = [e.clientX, e.clientY]; });
    this.renderer.domElement.addEventListener('pointerup', (e) => this._onClick(e));

    new ResizeObserver(() => this.resize()).observe(container);
    this.resize();
    const loop = () => { this.controls.update(); this.renderer.render(this.scene, this.camera); requestAnimationFrame(loop); };
    loop();
  }

  resize() {
    const w = this.container.clientWidth, h = this.container.clientHeight;
    this.renderer.setSize(w, h);
    this.camera.aspect = w / Math.max(h, 1);
    this.camera.updateProjectionMatrix();
  }

  _onClick(e) {
    if (!this._down || this.draggingGizmo) return;
    if (Math.hypot(e.clientX - this._down[0], e.clientY - this._down[1]) > 4) return; // fue un arrastre
    const r = this.renderer.domElement.getBoundingClientRect();
    const ndc = new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
    this.raycaster.setFromCamera(ndc, this.camera);
    const hit = this.raycaster.intersectObjects(this.meshes.filter((m) => m.visible), false)[0];
    const idx = hit ? this.meshes.indexOf(hit.object) : -1;
    this.onPick?.(idx, e.shiftKey || e.metaKey || e.ctrlKey);
  }

  setPieces(pieces) {
    for (const m of this.meshes) { m.geometry.dispose(); m.material.dispose(); m.children.forEach((c) => c.userData.back && c.material.dispose()); }
    this.piecesGroup.clear();
    this.meshes = pieces.map((p, i) => {
      const indexed = new THREE.BufferGeometry();
      indexed.setAttribute('position', new THREE.BufferAttribute(p.positions, 3));
      indexed.setIndex(new THREE.BufferAttribute(p.indices, 1));
      // Normales suaves en superficies curvas pero aristas vivas (>35°) en caras de corte y conectores
      const g = toCreasedNormals(indexed, (35 * Math.PI) / 180);
      indexed.dispose();
      const color = p.kind === 'dowel' ? new THREE.Color(0xdddddd) : pieceColor(i);
      const mat = new THREE.MeshStandardMaterial({ color, roughness: 0.55, metalness: 0.05, clippingPlanes: [this.sectionPlane] });
      const mesh = new THREE.Mesh(g, mat);
      // Caras traseras en un tono oscuro: con la vista de sección, lo que se ve "por dentro"
      // (paredes cortadas y cavidad del vaciado) se distingue del exterior.
      const back = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ color: color.clone().multiplyScalar(0.35), side: THREE.BackSide, clippingPlanes: [this.sectionPlane] }));
      back.userData.back = true;
      back.raycast = () => {};
      mesh.add(back);
      mesh.userData = { center: new THREE.Vector3(...p.center), baseColor: color.clone(), kind: p.kind };
      this.piecesGroup.add(mesh);
      return mesh;
    });
    this._layout();
    this.highlight(this.selected);
    this.resetModelGizmo();
  }

  setModelBox(box) {
    if (!box) return;
    this.modelBox = box;
    this.modelCenter.set((box.min[0] + box.max[0]) / 2, (box.min[1] + box.max[1]) / 2, (box.min[2] + box.max[2]) / 2);
  }

  frame() {
    if (!this.modelBox) return;
    const b = this.modelBox;
    const size = Math.hypot(b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]);
    this.controls.target.copy(this.modelCenter);
    this.camera.position.copy(this.modelCenter).add(new THREE.Vector3(0.9, -1.5, 0.8).multiplyScalar(size));
    this.camera.near = size / 200; this.camera.far = size * 50;
    this.camera.updateProjectionMatrix();
    const gs = Math.ceil((size * 2) / 100) * 100;
    this.scene.remove(this.grid);
    this.grid = new THREE.GridHelper(gs, Math.round(gs / 10), 0x3a3f4b, 0x262a33);
    this.grid.rotation.x = Math.PI / 2;
    this.scene.add(this.grid);
  }

  /**
   * Resalta los conectores en "rayos X": se dibujan por encima de todo (sin prueba de profundidad)
   * para verlos aunque estén dentro de las piezas. Pin = dorado, agujero = rojo.
   * Cada marcador es hijo de la malla de su pieza, así se mueve con la vista explosionada.
   */
  setMarkers(markers = [], visible = true) {
    for (const m of this.meshes) {
      for (const c of m.children.slice()) if (c.userData.marker) { c.geometry.dispose(); m.remove(c); }
    }
    this._markerCount = markers.length;
    if (!this._markerMats) {
      const mk = (color, opacity) => new THREE.MeshBasicMaterial({ color, transparent: true, opacity, depthTest: false, depthWrite: false, clippingPlanes: [this.sectionPlane] });
      this._markerMats = { pin: mk(0xffc531, 0.95), hole: mk(0xff3355, 0.55) };
    }
    const up = new THREE.Vector3(0, 1, 0);
    for (const mk of markers) {
      const mesh = this.meshes[mk.piece];
      if (!mesh) continue;
      const g = mk.shape === 'square'
        ? new THREE.BoxGeometry(mk.radius * 2, mk.length, mk.radius * 2)
        : new THREE.CylinderGeometry(mk.radius, mk.radius, mk.length, 24);
      const obj = new THREE.Mesh(g, this._markerMats[mk.kind]);
      obj.quaternion.setFromUnitVectors(up, new THREE.Vector3(...mk.dir).normalize());
      obj.position.set(...mk.center);
      obj.renderOrder = mk.kind === 'pin' ? 1000 : 999;
      obj.visible = visible;
      obj.userData.marker = true;
      mesh.add(obj);
    }
  }

  showMarkers(v) {
    for (const m of this.meshes) for (const c of m.children) if (c.userData.marker) c.visible = v;
  }

  /**
   * Vista previa del vaciado: la cavidad se dibuja en naranja y las piezas se vuelven
   * semitransparentes para verla dentro. null = quitar la vista previa.
   */
  setCavityPreview(buf) {
    if (this.cavityMesh) {
      this.scene.remove(this.cavityMesh);
      this.cavityMesh.geometry.dispose();
      this.cavityMesh.material.dispose();
      this.cavityMesh = null;
    }
    const show = !!(buf && buf.indices.length);
    if (show) {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(buf.positions, 3));
      g.setIndex(new THREE.BufferAttribute(buf.indices, 1));
      g.computeVertexNormals();
      const mat = new THREE.MeshStandardMaterial({ color: 0xff8a3d, roughness: 0.7, side: THREE.DoubleSide, clippingPlanes: [this.sectionPlane] });
      this.cavityMesh = new THREE.Mesh(g, mat);
      this.cavityMesh.raycast = () => {};
      this.scene.add(this.cavityMesh);
    }
    this._setGhost(show);
  }

  /** Piezas semitransparentes (para ver la cavidad dentro). */
  _setGhost(on) {
    for (const m of this.meshes) {
      m.material.transparent = on;
      m.material.opacity = on ? 0.3 : 1;
      m.material.depthWrite = !on;
      m.material.needsUpdate = true;
      for (const c of m.children) if (c.userData.back) c.visible = !on;
    }
  }

  setExplode(f) {
    this.explode = f;
    this._layout();
    // El hueco está en coordenadas del modelo armado: con vista explosionada se oculta
    if (this.cavityMesh && f > 0) this.setCavityPreview(null);
  }

  /** f = 0..1 de la altura del modelo; 1 = sin corte. */
  setSection(f) {
    if (!this.modelBox || f >= 1) { this.sectionPlane.constant = 1e9; return; }
    const z0 = this.modelBox.min[2], z1 = this.modelBox.max[2];
    // Con la vista explosionada las piezas suben; se corta en coordenadas del mundo
    const lift = this.explode * (this.modelCenter.z - z0) * 2;
    this.sectionPlane.constant = z0 + f * (z1 - z0 + lift);
  }

  _layout() {
    // Vista explosionada: cada pieza se aleja del centro del modelo según su propio centro.
    const dowels = this.meshes.filter((m) => m.userData.kind === 'dowel');
    // Elevar todo para que ninguna pieza quede bajo la cama al separarlas
    const lift = this.modelBox ? this.explode * (this.modelCenter.z - this.modelBox.min[2]) : 0;
    for (const m of this.meshes) {
      if (m.userData.kind === 'dowel') continue;
      const d = m.userData.center.clone().sub(this.modelCenter).multiplyScalar(this.explode);
      d.z += lift;
      m.position.copy(d);
    }
    // Las clavijas sueltas se ordenan en fila junto al modelo
    if (this.modelBox) {
      dowels.forEach((m, i) => {
        const c = m.userData.center;
        m.position.set(this.modelBox.max[0] + 30 + (i % 10) * 15 - c[0], this.modelBox.min[1] + Math.floor(i / 10) * 25 - c[1], -c[2] + 5);
      });
    }
  }

  highlight(sel) {
    this.selected = new Set(sel);
    this.meshes.forEach((m, i) => {
      const on = this.selected.has(i);
      m.material.emissive = new THREE.Color(on ? 0x553300 : 0x000000);
      m.material.color = on ? m.userData.baseColor.clone().lerp(new THREE.Color(0xffffff), 0.35) : m.userData.baseColor.clone();
    });
  }

  setVisible(i, v) { if (this.meshes[i]) this.meshes[i].visible = v; }

  // ---------- Plano de corte manual ----------
  showCutPlane(show, { width, height, infinite }) {
    this.cutPlane.visible = show;
    if (show) this.gizmo.attach(this.cutPlane); else this.gizmo.detach();
    this.gizmoHelper.visible = show;
    if (this.modelBox) {
      const b = this.modelBox;
      const diag = Math.hypot(b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]);
      const w = infinite ? diag * 1.6 : width, h = infinite ? diag * 1.6 : height;
      this.cutPlaneMesh.scale.set(w, h, 1);
      this.cutPlaneEdges.scale.set(w, h, 1);
      this.cutPlaneArrow.setLength(Math.max(20, diag * 0.12), Math.max(8, diag * 0.03), Math.max(5, diag * 0.02));
    }
  }

  setGizmoMode(mode) { this.gizmo.setMode(mode); }

  /** Matriz del movimiento hecho con el gizmo del modelo desde que empezó el arrastre. */
  _modelDelta() {
    this.modelPivot.updateMatrix();
    return this.modelPivot.matrix.clone().multiply(this._pivotStart.clone().invert());
  }

  enableModelGizmo(on, mode = 'translate') {
    this.modelMode = on;
    this.modelGizmo.setMode(mode);
    if (on) {
      this.resetModelGizmo();
      this.modelGizmo.attach(this.modelPivot);
    } else {
      this.modelGizmo.detach();
    }
    this.modelGizmoHelper.visible = on;
  }

  /** Tras recibir la geometría transformada: la vista vuelve a identidad y el pivote al centro nuevo. */
  resetModelGizmo() {
    this.piecesGroup.matrix.identity();
    this.piecesGroup.matrixWorldNeedsUpdate = true;
    this.modelPivot.position.copy(this.modelCenter);
    this.modelPivot.quaternion.identity();
    this.modelPivot.scale.set(1, 1, 1);
    this.modelPivot.updateMatrix();
    this._pivotStart.copy(this.modelPivot.matrix);
  }

  resetCutPlane(axis = 'z') {
    this.cutPlane.position.copy(this.modelCenter);
    this.cutPlane.quaternion.identity();
    if (axis === 'x') this.cutPlane.rotation.set(0, Math.PI / 2, 0);
    if (axis === 'y') this.cutPlane.rotation.set(-Math.PI / 2, 0, 0);
    this.cutPlane.updateMatrixWorld();
    this.onPlaneChange?.();
  }

  cutPlaneParams() {
    const p = this.cutPlane;
    p.updateMatrixWorld();
    const n = new THREE.Vector3(0, 0, 1).applyQuaternion(p.quaternion);
    const u = new THREE.Vector3(1, 0, 0).applyQuaternion(p.quaternion);
    return { center: p.position.toArray(), n: n.toArray(), u: u.toArray() };
  }

  // ---------- Vista previa de cuadrícula / radial ----------
  clearPreview() {
    this.previewGroup.traverse((o) => { o.geometry?.dispose(); o.material?.dispose(); });
    this.previewGroup.clear();
  }

  _quad(w, h, color = 0x29d3c6) {
    const g = new THREE.Group();
    g.add(new THREE.Mesh(new THREE.PlaneGeometry(w, h), new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.18, side: THREE.DoubleSide, depthWrite: false })));
    g.add(new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.PlaneGeometry(w, h)), new THREE.LineBasicMaterial({ color })));
    return g;
  }

  previewGrid(planes) {
    this.clearPreview();
    if (!this.modelBox) return;
    const b = this.modelBox, pad = 10;
    const size = [b.max[0] - b.min[0] + 2 * pad, b.max[1] - b.min[1] + 2 * pad, b.max[2] - b.min[2] + 2 * pad];
    for (const p of planes) {
      const k = p.normal.indexOf(1);
      let q;
      if (k === 0) { q = this._quad(size[1], size[2], 0xff5577); q.rotation.set(0, Math.PI / 2, 0); q.position.set(p.offset, this.modelCenter.y, this.modelCenter.z); }
      if (k === 1) { q = this._quad(size[0], size[2], 0x55ff88); q.rotation.set(Math.PI / 2, 0, 0); q.position.set(this.modelCenter.x, p.offset, this.modelCenter.z); }
      if (k === 2) { q = this._quad(size[0], size[1], 0x29d3c6); q.position.set(this.modelCenter.x, this.modelCenter.y, p.offset); }
      this.previewGroup.add(q);
    }
  }

  previewRadial({ axis, sectors, angleOffset, rings, center, radius, length }) {
    this.clearPreview();
    const g = new THREE.Group();
    for (let i = 0; i < sectors && sectors >= 2; i++) {
      const ang = ((angleOffset + (360 * i) / sectors) * Math.PI) / 180;
      const q = this._quad(radius, length, 0xffc531);
      // Medio plano que sale del eje hacia afuera, en el sistema local (eje = Z)
      q.rotation.set(Math.PI / 2, 0, 0);
      q.position.set(radius / 2, 0, 0);
      const holder = new THREE.Group();
      holder.add(q);
      holder.rotation.z = ang;
      g.add(holder);
    }
    for (let k = 1; k <= rings; k++) {
      const r = (radius * k) / (rings + 1);
      const cyl = new THREE.Mesh(new THREE.CylinderGeometry(r, r, length, 64, 1, true),
        new THREE.MeshBasicMaterial({ color: 0x29d3c6, wireframe: true, transparent: true, opacity: 0.35 }));
      cyl.rotation.x = Math.PI / 2;
      g.add(cyl);
    }
    // Misma base que usa el motor (engine/cuts.js): el eje local Z es el eje radial
    const a = { x: [1, 0, 0], y: [0, 1, 0], z: [0, 0, 1] }[axis];
    g.matrixAutoUpdate = false;
    g.matrix.fromArray(alignZ(a, center));
    this.previewGroup.add(g);
  }

  showBed(show, printer) {
    this.bedGroup.clear();
    if (!show) return;
    const [w, d, h] = printer;
    const box = new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.BoxGeometry(w, d, h)), new THREE.LineBasicMaterial({ color: 0x8892a6 }));
    box.position.set(this.modelCenter.x, this.modelCenter.y, h / 2);
    this.bedGroup.add(box);
  }
}
