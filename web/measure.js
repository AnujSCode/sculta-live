// Onshape-style measuring: hover to preview, click faces / edges / corners to select, read the panel.
// One item shows its own size; two items show distance, center-to-center and angle.
import * as THREE from 'three';
import { LineSegments2 } from 'three/addons/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/addons/lines/LineSegmentsGeometry.js';
import { LineMaterial } from 'three/addons/lines/LineMaterial.js';
import { computeBoundsTree, disposeBoundsTree, acceleratedRaycast } from 'three-mesh-bvh';
import { analyzeMesh, entityBVH, minDistance, sub, add, scale, dot, cross, len, dist } from './topology.js';

THREE.BufferGeometry.prototype.computeBoundsTree = computeBoundsTree;
THREE.BufferGeometry.prototype.disposeBoundsTree = disposeBoundsTree;
THREE.Mesh.prototype.raycast = acceleratedRaycast;

export const UNITS = {
  mm: { label: 'mm', perMetre: 1000, decimals: 2 },
  cm: { label: 'cm', perMetre: 100, decimals: 3 },
  m: { label: 'm', perMetre: 1, decimals: 4 },
  in: { label: 'in', perMetre: 1 / 0.0254, decimals: 3 },
  ft: { label: 'ft', perMetre: 1 / 0.3048, decimals: 4 },
};

const COLORS = { hover: 0xffb020, selected: 0x3d9bff, min: 0xffd166, center: 0x7dd3fc };
const VERTEX_PX = 10;
const EDGE_PX = 7;

const NAMES = {
  plane: 'Planar face', cylinder: 'Cylindrical face', surface: 'Curved face',
  line: 'Line edge', circle: 'Circular edge', arc: 'Arc edge', curve: 'Edge', vertex: 'Vertex',
};
const nameOf = (e) => NAMES[e.kind === 'vertex' ? 'vertex' : e.type];

// glTF is Y-up; Sculta (and the sizes shown in the sidebar) are Z-up.
const toSculta = (p) => [p[0], -p[2], p[1]];

export class MeasureTool {
  constructor({ scene, camera, renderer, panel, labels, tip }) {
    this.scene = scene;
    this.camera = camera;
    this.renderer = renderer;
    this.canvas = renderer.domElement;
    this.panel = panel;
    this.labelLayer = labels;
    this.tip = tip;
    this.enabled = true;
    this.units = 'mm';
    this.decimals = UNITS.mm.decimals;
    this.topos = [];
    this.meshes = [];
    this.hover = null;
    this.selection = [];
    this.labels = [];
    this.layer = new THREE.Group();
    this.layer.renderOrder = 10;
    scene.add(this.layer);
    this.hoverObj = null;
    this.selObjs = [];
    this.resultObjs = [];
    this.raycaster = new THREE.Raycaster();
    this.raycaster.firstHitOnly = true;
    this.lineMats = [];
    this.size = new THREE.Vector2(1, 1);
    this.mouse = null;
    this.pending = false;
    this.down = null;
    this.bindEvents();
  }

  // ---------- model ----------

  // The face/edge analysis runs just after the model appears (or on first pick, if sooner),
  // so live updates aren't held up by it.
  setModel(root) {
    this.clear();
    this.disposeEntities();
    this.meshes = [];
    root.updateMatrixWorld(true);
    root.traverse((o) => { if (o.isMesh && !o.userData.isEdges) this.meshes.push(o); });
    this.topos = [];
    this.analyzed = false;
    this.buildPickArrays();
    clearTimeout(this.analyzeTimer);
    this.analyzeTimer = setTimeout(() => this.analyze(), 80);
  }

  analyze() {
    if (this.analyzed) return;
    clearTimeout(this.analyzeTimer);
    const t0 = performance.now();
    for (const mesh of this.meshes) {
      if (!mesh.geometry.boundsTree) mesh.geometry.computeBoundsTree();
      const topo = analyzeMesh(mesh, THREE);
      for (const list of [topo.faces, topo.edges, topo.vertices]) for (const ent of list) ent.topo = topo;
      this.topos.push(topo);
    }
    this.buildPickArrays();
    this.analyzed = true;
    this.analysisMs = performance.now() - t0;
  }

  disposeEntities() {
    for (const topo of this.topos) {
      for (const list of [topo.faces, topo.edges, topo.vertices]) {
        for (const ent of list) if (ent._hl) { ent._hl.dispose(); ent._hl = null; }
      }
    }
  }

  buildPickArrays() {
    const segs = [], segOwner = [], verts = [], vertOwner = [];
    for (const topo of this.topos) {
      for (const e of topo.edges) {
        const n = e.pts.length;
        const count = e.closed ? n : n - 1;
        for (let i = 0; i < count; i++) {
          const a = e.pts[i], b = e.pts[(i + 1) % n];
          segs.push(a[0], a[1], a[2], b[0], b[1], b[2]);
          segOwner.push(e);
        }
      }
      for (const vx of topo.vertices) { verts.push(...vx.p); vertOwner.push(vx); }
    }
    this.segs = Float64Array.from(segs);
    this.segOwner = segOwner;
    this.verts = Float64Array.from(verts);
    this.vertOwner = vertOwner;
    this.diag = Math.max(1e-6, ...this.topos.map((t) => t.diag));
  }

  // ---------- settings ----------

  setEnabled(on) {
    if (on === this.enabled) return;
    this.enabled = on;
    if (!on) { this.setHover(null); this.clear(); }
  }

  setUnits(units, decimals = UNITS[units].decimals) {
    this.units = units;
    this.decimals = decimals;
    this.refresh();
  }

  setSize(w, h) {
    this.size.set(w, h);
    for (const m of this.lineMats) m.resolution.set(w, h);
  }

  // ---------- formatting ----------

  fmtLen(m) {
    const u = UNITS[this.units];
    return `${(m * u.perMetre).toFixed(this.decimals)} ${u.label}`;
  }

  fmtArea(m2) {
    const u = UNITS[this.units];
    return `${(m2 * u.perMetre * u.perMetre).toFixed(this.decimals)} ${u.label}²`;
  }

  fmtAngle(rad) {
    return `${(rad / (Math.PI / 180)).toFixed(2)}°`;
  }

  fmtXYZ(v, absolute = false) {
    const u = UNITS[this.units];
    const s = toSculta(v).map((c) => ((absolute ? Math.abs(c) : c) * u.perMetre).toFixed(this.decimals));
    return `${s.join(', ')} ${u.label}`;
  }

  // ---------- picking ----------

  bindEvents() {
    const c = this.canvas;
    c.addEventListener('pointermove', (e) => {
      if (!this.enabled) return;
      this.mouse = this.localXY(e);
      if (e.buttons) { this.setHover(null); return; }
      if (!this.pending) {
        this.pending = true;
        requestAnimationFrame(() => { this.pending = false; if (this.mouse) this.setHover(this.pick(this.mouse)); });
      }
    });
    c.addEventListener('pointerleave', () => { this.mouse = null; this.setHover(null); });
    c.addEventListener('pointerdown', (e) => { this.down = e.button === 0 ? this.localXY(e) : null; });
    c.addEventListener('pointerup', (e) => {
      if (!this.enabled || e.button !== 0 || !this.down) return;
      const p = this.localXY(e);
      const moved = Math.hypot(p.x - this.down.x, p.y - this.down.y);
      this.down = null;
      if (moved > 4) return;
      const hit = this.pick(p);
      if (!hit) { this.clear(); return; }
      this.toggle(hit);
    });
  }

  localXY(e) {
    const r = this.canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top, w: r.width, h: r.height };
  }

  shown(obj) {
    for (let o = obj; o; o = o.parent) if (!o.visible) return false;
    return true;
  }

  pickMeshes() {
    return this.meshes.filter((m) => this.shown(m));
  }

  cameraPos() {
    return new THREE.Vector3().setFromMatrixPosition(this.camera.matrixWorld);
  }

  // Is the world point p visible from the camera (not hidden behind the model)?
  visible(p, meshes) {
    const cam = this.cameraPos();
    const dir = new THREE.Vector3(p[0], p[1], p[2]).sub(cam);
    const d = dir.length();
    this.raycaster.set(cam, dir.normalize());
    this.raycaster.far = d;
    const hits = this.raycaster.intersectObjects(meshes, false);
    this.raycaster.far = Infinity;
    const tol = Math.max(this.diag * 2e-3, d * 1e-3);
    return !hits.length || hits[0].distance >= d - tol;
  }

  pick({ x, y, w, h }) {
    this.analyze();
    if (!this.topos.length) return null;
    const meshes = this.pickMeshes();
    const cam = this.camera;
    cam.updateMatrixWorld();
    const M = new THREE.Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse).elements;
    const project = (X, Y, Z) => {
      const cw = M[3] * X + M[7] * Y + M[11] * Z + M[15];
      if (cw <= 0) return null;
      return [((M[0] * X + M[4] * Y + M[8] * Z + M[12]) / cw + 1) * 0.5 * w, (1 - (M[1] * X + M[5] * Y + M[9] * Z + M[13]) / cw) * 0.5 * h];
    };
    const shownTopo = (ent) => this.shown(ent.topo.mesh);

    // 1. Corners.
    const vc = [];
    for (let i = 0; i < this.vertOwner.length; i++) {
      const s = project(this.verts[i * 3], this.verts[i * 3 + 1], this.verts[i * 3 + 2]);
      if (!s) continue;
      const d = Math.hypot(s[0] - x, s[1] - y);
      if (d <= VERTEX_PX) vc.push([d, i]);
    }
    vc.sort((a, b) => a[0] - b[0]);
    for (const [, i] of vc.slice(0, 4)) {
      const ent = this.vertOwner[i];
      if (shownTopo(ent) && this.visible(ent.p, meshes)) return ent;
    }

    // 2. Edges.
    const ec = [];
    const S = this.segs;
    for (let i = 0; i < this.segOwner.length; i++) {
      const o = i * 6;
      const a = project(S[o], S[o + 1], S[o + 2]);
      const b = project(S[o + 3], S[o + 4], S[o + 5]);
      if (!a || !b) continue;
      const dx = b[0] - a[0], dy = b[1] - a[1];
      const l2 = dx * dx + dy * dy;
      const t = l2 > 0 ? Math.max(0, Math.min(1, ((x - a[0]) * dx + (y - a[1]) * dy) / l2)) : 0;
      const d = Math.hypot(a[0] + t * dx - x, a[1] + t * dy - y);
      if (d <= EDGE_PX) ec.push([d, i, t]);
    }
    ec.sort((m, n) => m[0] - n[0]);
    for (const [, i, t] of ec.slice(0, 6)) {
      const ent = this.segOwner[i];
      if (!shownTopo(ent)) continue;
      const o = i * 6;
      const p = [S[o] + t * (S[o + 3] - S[o]), S[o + 1] + t * (S[o + 4] - S[o + 1]), S[o + 2] + t * (S[o + 5] - S[o + 2])];
      if (this.visible(p, meshes)) return ent;
    }

    // 3. Faces.
    this.raycaster.setFromCamera(new THREE.Vector2((x / w) * 2 - 1, -(y / h) * 2 + 1), cam);
    const hit = this.raycaster.intersectObjects(meshes, false)[0];
    if (!hit) return null;
    const topo = this.topos.find((tp) => tp.mesh === hit.object);
    const fid = topo?.triFace[hit.faceIndex];
    return fid >= 0 ? topo.faces[fid] : null;
  }

  // ---------- highlight graphics ----------

  fatLines(positions, color, { width = 3, dashed = false, dash = 1 } = {}) {
    const geom = new LineSegmentsGeometry().setPositions(positions);
    // Dash lengths are in world units (metres), so they are scaled to the line.
    const mat = new LineMaterial({ color, linewidth: width, depthTest: false, transparent: true, dashed, dashSize: dash, gapSize: dash * 0.6 });
    mat.resolution.copy(this.size);
    this.lineMats.push(mat);
    const line = new LineSegments2(geom, mat);
    if (dashed) line.computeLineDistances();
    line.renderOrder = 20;
    return line;
  }

  dots(points, color, size = 9) {
    const g = new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute(points.flat(), 3));
    const m = new THREE.PointsMaterial({ color, size, sizeAttenuation: false, depthTest: false, transparent: true });
    const p = new THREE.Points(g, m);
    p.renderOrder = 21;
    return p;
  }

  highlight(ent, color) {
    if (ent.kind === 'vertex') return this.dots([ent.p], color, 11);
    if (ent.kind === 'edge') {
      const pos = [];
      const n = ent.pts.length;
      for (let i = 0; i < (ent.closed ? n : n - 1); i++) pos.push(...ent.pts[i], ...ent.pts[(i + 1) % n]);
      return this.fatLines(pos, color, { width: 4 });
    }
    if (!ent._hl) {
      const { P, T } = ent.topo;
      const arr = new Float32Array(ent.tris.length * 9);
      ent.tris.forEach((t, i) => {
        for (let k = 0; k < 3; k++) {
          const id = T[t * 3 + k];
          arr.set([P[id * 3], P[id * 3 + 1], P[id * 3 + 2]], i * 9 + k * 3);
        }
      });
      ent._hl = new THREE.BufferGeometry().setAttribute('position', new THREE.BufferAttribute(arr, 3));
    }
    const mat = new THREE.MeshBasicMaterial({
      color, transparent: true, opacity: 0.5, side: THREE.DoubleSide, depthWrite: false,
      polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
    });
    const m = new THREE.Mesh(ent._hl, mat);
    m.userData.cachedGeometry = true; // freed with the model, not per highlight
    m.renderOrder = 15;
    return m;
  }

  drop(obj) {
    if (!obj) return;
    this.layer.remove(obj);
    obj.material?.dispose();
    if (obj.material instanceof LineMaterial) this.lineMats = this.lineMats.filter((m) => m !== obj.material);
    if (!obj.userData.cachedGeometry) obj.geometry?.dispose();
  }

  setHover(ent) {
    if (ent === this.hover) return;
    this.hover = ent;
    this.drop(this.hoverObj);
    this.hoverObj = null;
    this.canvas.style.cursor = ent ? 'pointer' : '';
    if (ent) {
      this.hoverObj = this.highlight(ent, COLORS.hover);
      this.layer.add(this.hoverObj);
    }
    this.showTip(ent);
  }

  showTip(ent) {
    if (!this.tip) return;
    if (!ent || !this.mouse) { this.tip.hidden = true; return; }
    let text = nameOf(ent);
    if (ent.type === 'cylinder' || ent.type === 'circle') text += ` · Ø${this.fmtLen(2 * ent.radius)}`;
    else if (ent.type === 'arc') text += ` · R${this.fmtLen(ent.radius)}`;
    else if (ent.type === 'line') text += ` · ${this.fmtLen(ent.length)}`;
    this.tip.textContent = text;
    this.tip.hidden = false;
    this.tip.style.left = `${this.mouse.x + 14}px`;
    this.tip.style.top = `${this.mouse.y + 16}px`;
  }

  // ---------- selection ----------

  toggle(ent) {
    const i = this.selection.indexOf(ent);
    if (i >= 0) this.selection.splice(i, 1);
    else this.selection.push(ent);
    this.refresh();
  }

  clear() {
    this.selection = [];
    this.refresh();
  }

  refresh() {
    for (const o of this.selObjs) this.drop(o);
    for (const o of this.resultObjs) this.drop(o);
    this.selObjs = [];
    this.resultObjs = [];
    for (const l of this.labels) l.el.remove();
    this.labels = [];
    for (const ent of this.selection) {
      const o = this.highlight(ent, COLORS.selected);
      this.layer.add(o);
      this.selObjs.push(o);
    }
    this.renderPanel(this.measure());
    if (this.hover) this.showTip(this.hover);
  }

  // ---------- measurement ----------

  centerOf(e) {
    if (e.kind === 'vertex') return { point: e.p };
    if (e.type === 'circle' || e.type === 'arc') return { point: e.center };
    if (e.type === 'cylinder') return { line: { p: e.center, d: e.axis } };
    return null;
  }

  directionOf(e) {
    if (e.type === 'plane') return { d: e.normal, plane: true };
    if (e.type === 'line') return { d: e.dir };
    if (e.type === 'cylinder') return { d: e.axis };
    return null;
  }

  single(e) {
    const rows = [];
    if (e.kind === 'vertex') {
      const [x, y, z] = toSculta(e.p);
      return [['X', this.fmtLen(x)], ['Y', this.fmtLen(y)], ['Z', this.fmtLen(z)]];
    }
    if (e.type === 'circle') rows.push(['Diameter', this.fmtLen(2 * e.radius)], ['Radius', this.fmtLen(e.radius)], ['Circumference', this.fmtLen(e.length)]);
    else if (e.type === 'arc') rows.push(['Radius', this.fmtLen(e.radius)], ['Diameter', this.fmtLen(2 * e.radius)], ['Arc length', this.fmtLen(e.length)], ['Arc angle', this.fmtAngle(e.sweep)]);
    else if (e.type === 'line' || e.type === 'curve') rows.push(['Length', this.fmtLen(e.length)]);
    else if (e.type === 'cylinder') rows.push(['Diameter', this.fmtLen(2 * e.radius)], ['Radius', this.fmtLen(e.radius)], ['Length', this.fmtLen(e.height)], ['Area', this.fmtArea(e.area)]);
    else if (e.kind === 'face') rows.push(['Area', this.fmtArea(e.area)]);
    return rows;
  }

  measure() {
    const sel = this.selection;
    const out = { title: '', rows: [], lines: [] };
    if (!sel.length) return out;
    out.title = sel.length <= 2 ? sel.map(nameOf).join(' + ') : `${sel.length} items`;
    if (sel.length === 1) { out.rows = this.single(sel[0]); return out; }

    if (sel.length > 2) {
      if (sel.every((e) => e.kind === 'face')) out.rows.push(['Total area', this.fmtArea(sel.reduce((s, e) => s + e.area, 0))]);
      if (sel.every((e) => e.kind === 'edge')) out.rows.push(['Total length', this.fmtLen(sel.reduce((s, e) => s + e.length, 0))]);
      out.rows.push(['', 'Pick two items to measure between them.']);
      return out;
    }

    const [a, b] = sel;
    const md = minDistance(entityBVH(a, a.topo), entityBVH(b, b.topo));
    if (md) {
      out.rows.push(['Distance', this.fmtLen(md.d)]);
      if (md.d > 0) {
        out.rows.push(['ΔX, ΔY, ΔZ', this.fmtXYZ(sub(md.q, md.p), true)]);
        out.lines.push({ p: md.p, q: md.q, color: COLORS.min, label: this.fmtLen(md.d) });
      }
    }

    const ca = this.centerOf(a), cb = this.centerOf(b);
    if (ca && cb && !(a.kind === 'vertex' && b.kind === 'vertex')) {
      const cc = centerDistance(ca, cb);
      if (cc) {
        out.rows.push(['Center to center', this.fmtLen(cc.d)]);
        if (cc.d > 0) out.lines.push({ p: cc.p, q: cc.q, color: COLORS.center, dashed: true, label: `C–C ${this.fmtLen(cc.d)}` });
      }
    }

    // Plane-to-plane and plane-to-point distance along the normal (e.g. pocket depth).
    const plane = a.type === 'plane' ? a : b.type === 'plane' ? b : null;
    const other = plane === a ? b : a;
    if (plane) {
      let nd = null;
      if (other.type === 'plane' && Math.abs(Math.abs(dot(plane.normal, other.normal)) - 1) < 1e-4) nd = Math.abs(dot(sub(other.point, plane.point), plane.normal));
      else if (other.type !== 'plane') {
        const c = this.centerOf(other);
        if (c?.point) nd = Math.abs(dot(sub(c.point, plane.point), plane.normal));
      }
      if (nd != null) out.rows.push([other.type === 'plane' ? 'Plane to plane' : 'Normal distance', this.fmtLen(nd)]);
    }

    const da = this.directionOf(a), db = this.directionOf(b);
    if (da && db) {
      const acute = Math.acos(Math.min(1, Math.abs(dot(da.d, db.d))));
      const ang = da.plane === db.plane ? acute : Math.PI / 2 - acute;
      out.rows.push(['Angle', this.fmtAngle(ang)]);
    }
    return out;
  }

  renderPanel(res) {
    const panel = this.panel;
    for (const l of res.lines) {
      const line = this.fatLines([...l.p, ...l.q], l.color, { width: 2.5, dashed: !!l.dashed, dash: dist(l.p, l.q) / 14 });
      const ends = this.dots([l.p, l.q], l.color, 8);
      this.layer.add(line, ends);
      this.resultObjs.push(line, ends);
      const el = document.createElement('div');
      el.className = `mlabel${l.dashed ? ' center' : ''}`;
      el.textContent = l.label;
      this.labelLayer.append(el);
      this.labels.push({ el, at: scale(add(l.p, l.q), 0.5) });
    }
    if (!this.selection.length) { panel.hidden = true; return; }
    panel.hidden = false;
    panel.textContent = '';
    const head = document.createElement('div');
    head.className = 'mhead';
    const title = document.createElement('span');
    title.textContent = res.title;
    const clearBtn = document.createElement('button');
    clearBtn.textContent = 'Clear';
    clearBtn.title = 'Clear the selection (Esc)';
    clearBtn.addEventListener('click', () => this.clear());
    head.append(title, clearBtn);
    panel.append(head);
    const dl = document.createElement('dl');
    for (const [k, v] of res.rows) {
      const dt = document.createElement('dt');
      dt.textContent = k;
      const dd = document.createElement('dd');
      dd.textContent = v;
      if (!k) { dd.className = 'hint'; dd.style.gridColumn = '1 / -1'; dt.remove(); dl.append(dd); continue; }
      dl.append(dt, dd);
    }
    panel.append(dl);
  }

  // Per frame: keep labels pinned to their 3D points.
  update() {
    if (!this.labels.length) return;
    const w = this.size.x, h = this.size.y;
    const v = new THREE.Vector3();
    for (const l of this.labels) {
      v.set(l.at[0], l.at[1], l.at[2]).project(this.camera);
      const off = v.z > 1;
      l.el.style.display = off ? 'none' : '';
      l.el.style.transform = `translate(${((v.x + 1) / 2) * w}px, ${((1 - v.y) / 2) * h}px) translate(-50%, -50%)`;
    }
  }
}

// Distance between "centers": points (vertex, circle center) or lines (cylinder axes).
function centerDistance(a, b) {
  if (a.point && b.point) return { d: dist(a.point, b.point), p: a.point, q: b.point };
  if (a.line && b.point) { const r = centerDistance(b, a); return r && { d: r.d, p: r.q, q: r.p }; }
  if (a.point && b.line) {
    const q = add(b.line.p, scale(b.line.d, dot(sub(a.point, b.line.p), b.line.d)));
    return { d: dist(a.point, q), p: a.point, q };
  }
  const d1 = a.line.d, d2 = b.line.d;
  const n = cross(d1, d2);
  if (len(n) < 1e-6) {
    const q = add(b.line.p, scale(d2, dot(sub(a.line.p, b.line.p), d2)));
    return { d: dist(a.line.p, q), p: a.line.p, q };
  }
  // Skew axes: closest points between the two infinite lines.
  const r = sub(a.line.p, b.line.p);
  const A = dot(d1, d1), B = dot(d1, d2), C = dot(d2, d2), D = dot(d1, r), E = dot(d2, r);
  const den = A * C - B * B;
  const s = (B * E - C * D) / den, t = (A * E - B * D) / den;
  const p = add(a.line.p, scale(d1, s)), q = add(b.line.p, scale(d2, t));
  return { d: dist(p, q), p, q };
}
