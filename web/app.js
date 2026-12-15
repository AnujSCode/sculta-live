// Sculta Live viewer: polls /api/steps and shows the newest .glb (or the one you pick).
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { MeasureTool, UNITS } from './measure.js';

const POLL_MS = 800;
const EDGE_ANGLE = 25; // degrees: only creases sharper than this get an outline
const $ = (id) => document.getElementById(id);

const savedUnits = localStorage.getItem('sculta-live-units');
const state = {
  edges: true, wire: false, grid: true, follow: true, measure: true,
  units: UNITS[savedUnits] ? savedUnits : 'mm',
};

// ---------- scene ----------

const viewport = $('viewport');
const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.toneMapping = THREE.NeutralToneMapping;
viewport.appendChild(renderer.domElement);

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x1c1f25);
scene.environment = new THREE.PMREMGenerator(renderer).fromScene(new RoomEnvironment(), 0.04).texture;

const camera = new THREE.PerspectiveCamera(35, 1, 0.01, 1000);
camera.position.set(4, 3, 5);
const headlight = new THREE.DirectionalLight(0xffffff, 1.3);
headlight.position.set(1.5, 2.5, 1);
camera.add(headlight);
scene.add(camera);

const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
controls.dampingFactor = 0.12;

const edgeMaterial = new THREE.LineBasicMaterial({ color: 0x0a0c0f, transparent: true, opacity: 0.6 });

let model = null;
let grid = null;
let viewRadius = 0;

const measure = new MeasureTool({
  scene, camera, renderer,
  panel: $('measurePanel'), labels: $('measureLabels'), tip: $('hoverTip'),
});
measure.setUnits(state.units);
window.__scultaLive = { camera, controls, measure, scene }; // for debugging in the console

new ResizeObserver(() => {
  const w = viewport.clientWidth;
  const h = Math.max(viewport.clientHeight, 1);
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  measure.setSize(w, h);
}).observe(viewport);

renderer.setAnimationLoop(() => {
  controls.update();
  measure.update();
  renderer.render(scene, camera);
});

// ---------- model display ----------

const forMats = (obj, fn) => (Array.isArray(obj.material) ? obj.material : [obj.material]).forEach(fn);

function disposeTree(root) {
  root.traverse((o) => {
    o.geometry?.dispose();
    if (o.material && o.material !== edgeMaterial) {
      forMats(o, (m) => {
        for (const v of Object.values(m)) if (v?.isTexture) v.dispose();
        m.dispose();
      });
    }
  });
}

function showModel(gltf) {
  const next = gltf.scene;
  const meshes = [];
  next.traverse((o) => { if (o.isMesh) meshes.push(o); });

  let tris = 0;
  let verts = 0;
  for (const mesh of meshes) {
    const g = mesh.geometry;
    verts += g.attributes.position.count;
    tris += (g.index ? g.index.count : g.attributes.position.count) / 3;
    forMats(mesh, (m) => {
      m.polygonOffset = true; // keeps outlines from z-fighting with faces
      m.polygonOffsetFactor = 1;
      m.polygonOffsetUnits = 1;
      m.wireframe = state.wire;
    });
    const edges = new THREE.LineSegments(new THREE.EdgesGeometry(g, EDGE_ANGLE), edgeMaterial);
    edges.userData.isEdges = true;
    edges.visible = state.edges;
    mesh.add(edges);
  }

  if (model) {
    scene.remove(model);
    disposeTree(model);
  }
  model = next;
  scene.add(model);

  const box = new THREE.Box3().setFromObject(model);
  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());
  const radius = Math.max(size.length() / 2, 1e-6);

  // Keep the user's camera between steps unless the model moved or changed scale a lot.
  const lost = !viewRadius
    || radius / viewRadius > 2.5
    || radius / viewRadius < 0.4
    || center.distanceTo(controls.target) > viewRadius * 1.5;
  if (lost) frame(box);
  placeGrid(box);
  measure.setModel(model);

  const parts = next.children.filter((c) => {
    let hasMesh = false;
    c.traverse((o) => { if (o.isMesh) hasMesh = true; });
    return hasMesh;
  });

  return {
    tris: Math.round(tris),
    verts,
    size,
    parts,
    approximate: Boolean(gltf.asset?.extras?.boolean_approximate),
  };
}

function frame(box = model && new THREE.Box3().setFromObject(model)) {
  if (!box || box.isEmpty()) return;
  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());
  const radius = Math.max(size.length() / 2, 1e-6);
  const fov = THREE.MathUtils.degToRad(camera.fov) / 2;
  const fit = radius / Math.sin(Math.min(fov, Math.atan(Math.tan(fov) * camera.aspect)));
  // Front-right, slightly above. Sculta's front (-Y, Z up) is +Z in glTF's Y-up frame.
  const dir = new THREE.Vector3(1, 0.75, 1.25).normalize();
  camera.position.copy(center).addScaledVector(dir, fit * 1.35);
  camera.near = fit / 200;
  camera.far = fit * 200;
  camera.updateProjectionMatrix();
  controls.target.copy(center);
  controls.update();
  viewRadius = radius;
}

function niceCeil(x) {
  const p = 10 ** Math.floor(Math.log10(x));
  const m = x / p;
  return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 5 ? 5 : 10) * p;
}

function placeGrid(box) {
  if (grid) {
    scene.remove(grid);
    grid.geometry.dispose();
    grid.material.dispose();
  }
  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());
  const span = niceCeil(Math.max(size.x, size.z, 1e-3) * 4);
  const cell = span / 20;
  grid = new THREE.GridHelper(span, 20, 0x4a505b, 0x2c3139);
  grid.material.transparent = true;
  grid.material.opacity = 0.75;
  grid.position.set(
    Math.round(center.x / cell) * cell,
    box.min.y - span * 1e-4, // just under the model so the floor face doesn't flicker
    Math.round(center.z / cell) * cell,
  );
  grid.visible = state.grid;
  scene.add(grid);
}

function applyDisplay() {
  model?.traverse((o) => {
    if (o.userData.isEdges) o.visible = state.edges;
    else if (o.isMesh) forMats(o, (m) => { m.wireframe = state.wire; });
  });
  if (grid) grid.visible = state.grid;
  measure.setEnabled(state.measure);
  for (const b of document.querySelectorAll('[data-toggle]')) {
    b.setAttribute('aria-pressed', String(state[b.dataset.toggle]));
  }
  updateStatus();
}

// ---------- formatting ----------

// glTF is Y-up in metres; Sculta is Z-up, so report sizes as Sculta's X × Y × Z in the chosen unit.
function fmtSize(s) {
  const u = UNITS[state.units];
  return `${[s.x, s.z, s.y].map((d) => (d * u.perMetre).toFixed(u.decimals)).join(' × ')} ${u.label}`;
}

function ago(ms) {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h}h` : `${Math.round(h / 24)}d`;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

// ---------- steps ----------

let steps = [];
let signature = null;
let current = null; // the step on screen: { path, mtime, ... }
let lastInfo = null; // mesh stats for the step on screen
let pinned = null; // path to hold on when Live is off
let connected = null;
const failures = new Map();
const seen = new Set();
const keyOf = (s) => `${s.path}@${s.mtime}`;

async function poll() {
  try {
    const res = await fetch('/api/steps', { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    setConnected(true);
    $('emptyDir').textContent = data.modelsDir;
    const next = data.steps.map((s) => `${keyOf(s)}:${s.log?.length ?? 0}`).join('|');
    if (next !== signature) {
      const first = signature === null;
      signature = next;
      steps = data.steps;
      renderList(first);
      // A step's .txt log can land just after its .glb; refresh the panel when it does.
      const fresh = current && steps.find((s) => keyOf(s) === keyOf(current));
      if (fresh && fresh.log !== current.log && lastInfo) {
        current = fresh;
        renderInfo(current, lastInfo);
      }
    }
    await requestSync();
  } catch {
    setConnected(false);
  }
  setTimeout(poll, POLL_MS);
}

function pickTarget() {
  if (!steps.length) return null;
  if (state.follow) return steps[steps.length - 1];
  return steps.find((s) => s.path === pinned) ?? null;
}

let syncing = null;
function requestSync() {
  syncing ??= sync().finally(() => { syncing = null; });
  return syncing;
}

async function sync() {
  // Loop so a click made during a load is honoured as soon as that load finishes.
  for (let i = 0; i < 4; i++) {
    const target = pickTarget();
    if (!target) return;
    if (current && current.path === target.path && current.mtime === target.mtime) return;
    if ((failures.get(keyOf(target)) ?? 0) >= 3) return;
    if (!(await loadStep(target))) return; // likely still being written; next poll retries
  }
}

const loader = new GLTFLoader();

async function loadStep(step) {
  const key = keyOf(step);
  try {
    const url = `/models/${step.path.split('/').map(encodeURIComponent).join('/')}?v=${step.mtime}`;
    const gltf = await loader.loadAsync(url);
    const sameFile = current?.path === step.path;
    const info = showModel(gltf);
    lastInfo = info;
    current = step;
    failures.delete(key);
    renderInfo(step, info);
    markActive();
    document.title = `${step.name} · Sculta Live`;
    toast(`${sameFile ? 'Updated' : 'Showing'} ${step.name}`);
    return true;
  } catch (err) {
    const n = (failures.get(key) ?? 0) + 1;
    failures.set(key, n);
    if (n >= 3) toast(`Couldn't load ${step.name}`, true);
    console.warn('Sculta Live: load failed', step.path, err);
    return false;
  }
}

function renderList(first) {
  const list = $('steps');
  list.textContent = '';
  const grouped = steps.some((s) => s.group);
  let prevGroup = null;

  steps.forEach((s, i) => {
    if (grouped && s.group !== prevGroup) {
      list.append(el('div', 'group', s.group || 'models'));
    }
    prevGroup = s.group;

    const row = el('div', 'step');
    row.setAttribute('role', 'option');
    row.dataset.path = s.path;
    row.dataset.mtime = s.mtime;
    row.title = s.path;
    row.append(
      el('span', 'n', String(i + 1).padStart(2, '0')),
      el('span', 'name', s.name),
      el('span', 't', ago(s.mtime)),
    );
    const key = keyOf(s);
    if (!first && !seen.has(key)) row.classList.add('fresh');
    seen.add(key);
    row.addEventListener('click', () => select(s.path));
    list.append(row);
  });

  $('empty').hidden = steps.length > 0;
  markActive();
  if (state.follow) list.lastElementChild?.scrollIntoView({ block: 'nearest' });
}

function markActive() {
  for (const row of document.querySelectorAll('.step')) {
    const on = row.dataset.path === current?.path;
    row.classList.toggle('active', on);
    row.setAttribute('aria-selected', String(on));
  }
}

function select(path) {
  const latest = steps[steps.length - 1];
  state.follow = latest?.path === path;
  pinned = path;
  applyDisplay();
  requestSync();
}

function stepBy(delta) {
  if (!steps.length) return;
  const i = steps.findIndex((s) => s.path === current?.path);
  const next = steps[Math.min(steps.length - 1, Math.max(0, (i < 0 ? steps.length - 1 : i) + delta))];
  select(next.path);
  document.querySelector(`.step[data-path="${CSS.escape(next.path)}"]`)?.scrollIntoView({ block: 'nearest' });
}

function toggleFollow() {
  state.follow = !state.follow;
  if (!state.follow) pinned = current?.path ?? null;
  applyDisplay();
  if (state.follow) requestSync();
}

function renderInfo(step, info) {
  const box = $('info');
  box.hidden = false;
  box.textContent = '';
  box.append(el('h2', null, step.name));

  const dl = el('dl');
  const rows = [
    ['Size', fmtSize(info.size)],
    ['Triangles', info.tris.toLocaleString()],
    ['Vertices', info.verts.toLocaleString()],
    ['Saved', new Date(step.mtime).toLocaleTimeString()],
    ['File', step.path],
  ];
  for (const [k, v] of rows) dl.append(el('dt', null, k), el('dd', null, v));
  box.append(dl);

  if (info.approximate) {
    box.append(el('p', 'warn', 'A boolean in this step was approximate (the tool mesh was nudged). Check the log.'));
  }

  if (info.parts.length > 1) {
    const parts = el('div', 'parts');
    parts.append(el('p', null, `Parts (${info.parts.length})`));
    info.parts.forEach((p, i) => {
      const label = el('label');
      const box2 = el('input');
      box2.type = 'checkbox';
      box2.checked = p.visible;
      box2.addEventListener('change', () => { p.visible = box2.checked; });
      label.append(box2, document.createTextNode(p.name || `part ${i + 1}`));
      parts.append(label);
    });
    box.append(parts);
  }

  if (step.log) {
    const details = el('details');
    details.open = true;
    details.append(el('summary', null, 'Sculta output'), el('pre', 'log', step.log.trimEnd()));
    box.append(details);
  }
}

// ---------- status & feedback ----------

function setConnected(on) {
  if (connected === on) return;
  connected = on;
  updateStatus();
}

function updateStatus() {
  const status = $('status');
  const off = connected === false;
  status.className = `status ${off ? 'off' : state.follow ? 'live' : 'paused'}`;
  $('statusText').textContent = off ? 'Server stopped' : connected === null ? 'Connecting' : state.follow ? 'Live' : 'Paused';
}

let toastTimer = 0;
function toast(message, bad = false) {
  const t = $('toast');
  t.textContent = message;
  t.classList.toggle('bad', bad);
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 1800);
}

setInterval(() => {
  for (const row of document.querySelectorAll('.step')) {
    row.querySelector('.t').textContent = ago(Number(row.dataset.mtime));
  }
}, 1000);

// ---------- controls ----------

$('frameBtn').addEventListener('click', () => frame());
for (const b of document.querySelectorAll('[data-toggle]')) {
  b.addEventListener('click', () => {
    if (b.dataset.toggle === 'follow') toggleFollow();
    else {
      state[b.dataset.toggle] = !state[b.dataset.toggle];
      applyDisplay();
    }
  });
}

const unitSelect = $('unitSelect');
unitSelect.value = state.units;
unitSelect.addEventListener('change', () => {
  state.units = unitSelect.value;
  localStorage.setItem('sculta-live-units', state.units);
  measure.setUnits(state.units);
  if (current && lastInfo) renderInfo(current, lastInfo);
  unitSelect.blur(); // hand the keyboard shortcuts back
});

window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { measure.clear(); return; }
  if (e.ctrlKey || e.metaKey || e.altKey || e.target.closest?.('input, textarea, select')) return;
  const toggles = { e: 'edges', w: 'wire', g: 'grid', m: 'measure' };
  const k = e.key.toLowerCase();
  if (k === 'f') frame();
  else if (toggles[k]) { state[toggles[k]] = !state[toggles[k]]; applyDisplay(); }
  else if (k === 'l') toggleFollow();
  else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
    e.preventDefault();
    stepBy(e.key === 'ArrowUp' ? -1 : 1);
  }
});

applyDisplay();
poll();
