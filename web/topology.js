// Rebuilds CAD-style faces, edges and vertices from a triangle mesh so they can be picked and measured.
//
// Faces:    planes (coplanar triangles), cylinders (facets whose normals are all perpendicular to one
//           axis and whose vertices sit on one circle), and "surfaces" (any other smooth region,
//           e.g. fillets). Tangent faces stay separate, like in a CAD tool.
// Edges:    boundaries between two faces, split at corners, classified as line / circle / arc / curve.
// Vertices: the ends of open edges.
// All coordinates are world space (glTF: metres, Y up).

const DEG = Math.PI / 180;
const FACET_COS = Math.cos(0.5 * DEG); // triangles within 0.5 deg and on one plane form a flat facet
const SMOOTH_DEG = 25; // creases below this are treated as smooth (same surface or tangent)
const AXIS_TOL = Math.sin(1 * DEG); // a cylinder facet's normal must be within 1 deg of perpendicular
const CORNER_DEG = 35; // an edge chain is split where it turns more than this

// ---------- small vector helpers (plain [x, y, z] arrays) ----------

export const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const scale = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
export const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
export const len = (a) => Math.hypot(a[0], a[1], a[2]);
export const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
export const dist2 = (a, b) => (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2;
export const norm = (a) => { const l = len(a); return l > 0 ? [a[0] / l, a[1] / l, a[2] / l] : [0, 0, 0]; };
const clamp = (x, lo, hi) => (x < lo ? lo : x > hi ? hi : x);

// Two unit vectors perpendicular to n (and to each other).
export function basis(n) {
  const helper = Math.abs(n[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
  const u = norm(cross(n, helper));
  return [u, cross(n, u)];
}

// Least-squares (Kasa) circle through 2D points. Returns { cx, cy, r, maxErr } or null.
function fitCircle2D(xs, ys) {
  const n = xs.length;
  if (n < 3) return null;
  let mx = 0, my = 0;
  for (let i = 0; i < n; i++) { mx += xs[i]; my += ys[i]; }
  mx /= n; my /= n;
  let suu = 0, svv = 0, suv = 0, suuu = 0, svvv = 0, suvv = 0, svuu = 0;
  for (let i = 0; i < n; i++) {
    const u = xs[i] - mx, v = ys[i] - my;
    suu += u * u; svv += v * v; suv += u * v;
    suuu += u * u * u; svvv += v * v * v; suvv += u * v * v; svuu += v * u * u;
  }
  const det = suu * svv - suv * suv;
  if (Math.abs(det) < 1e-300) return null;
  const b1 = 0.5 * (suuu + suvv), b2 = 0.5 * (svvv + svuu);
  const uc = (b1 * svv - b2 * suv) / det;
  const vc = (b2 * suu - b1 * suv) / det;
  const r = Math.sqrt(uc * uc + vc * vc + (suu + svv) / n);
  const cx = uc + mx, cy = vc + my;
  let maxErr = 0;
  for (let i = 0; i < n; i++) maxErr = Math.max(maxErr, Math.abs(Math.hypot(xs[i] - cx, ys[i] - cy) - r));
  return Number.isFinite(r) ? { cx, cy, r, maxErr } : null;
}

// ---------- mesh analysis ----------

export function analyzeMesh(mesh, THREE) {
  const geom = mesh.geometry;
  const pos = geom.attributes.position;
  const index = geom.index;
  const triCount = Math.floor((index ? index.count : pos.count) / 3);
  mesh.updateWorldMatrix(true, false);
  const timing = {};
  let tick = performance.now();
  const lap = (name) => { const now = performance.now(); timing[name] = Math.round(now - tick); tick = now; };
  const v = new THREE.Vector3();

  // World positions, welded by position (exports split vertices along sharp edges).
  const raw = new Float64Array(pos.count * 3);
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < pos.count; i++) {
    v.fromBufferAttribute(pos, i).applyMatrix4(mesh.matrixWorld);
    raw[i * 3] = v.x; raw[i * 3 + 1] = v.y; raw[i * 3 + 2] = v.z;
    lo[0] = Math.min(lo[0], v.x); lo[1] = Math.min(lo[1], v.y); lo[2] = Math.min(lo[2], v.z);
    hi[0] = Math.max(hi[0], v.x); hi[1] = Math.max(hi[1], v.y); hi[2] = Math.max(hi[2], v.z);
  }
  const diag = Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) || 1;
  const q = diag * 1e-6;
  const ids = new Map();
  const remap = new Int32Array(pos.count);
  const plist = [];
  for (let i = 0; i < pos.count; i++) {
    const key = `${Math.round(raw[i * 3] / q)},${Math.round(raw[i * 3 + 1] / q)},${Math.round(raw[i * 3 + 2] / q)}`;
    let id = ids.get(key);
    if (id === undefined) {
      id = plist.length / 3;
      ids.set(key, id);
      plist.push(raw[i * 3], raw[i * 3 + 1], raw[i * 3 + 2]);
    }
    remap[i] = id;
  }
  const P = Float64Array.from(plist);
  const NV = P.length / 3;
  const pt = (id) => [P[id * 3], P[id * 3 + 1], P[id * 3 + 2]];

  lap('weld');
  // Triangles, normals, areas.
  const T = new Int32Array(triCount * 3);
  const N = new Float64Array(triCount * 3);
  const A = new Float64Array(triCount);
  const ok = new Uint8Array(triCount);
  for (let t = 0; t < triCount; t++) {
    for (let k = 0; k < 3; k++) T[t * 3 + k] = remap[index ? index.getX(t * 3 + k) : t * 3 + k];
    const a = T[t * 3], b = T[t * 3 + 1], c = T[t * 3 + 2];
    if (a === b || b === c || a === c) continue;
    const n = cross(sub(pt(b), pt(a)), sub(pt(c), pt(a)));
    const l = len(n);
    if (!(l > diag * diag * 1e-14)) continue;
    N[t * 3] = n[0] / l; N[t * 3 + 1] = n[1] / l; N[t * 3 + 2] = n[2] / l;
    A[t] = l / 2;
    ok[t] = 1;
  }
  const tn = (t) => [N[t * 3], N[t * 3 + 1], N[t * 3 + 2]];

  lap('triangles');
  // Edge adjacency (manifold edges only).
  const edgeMap = new Map();
  for (let t = 0; t < triCount; t++) {
    if (!ok[t]) continue;
    for (let e = 0; e < 3; e++) {
      const a = T[t * 3 + e], b = T[t * 3 + (e + 1) % 3];
      const key = a < b ? a * NV + b : b * NV + a;
      const rec = edgeMap.get(key);
      if (!rec) edgeMap.set(key, [t, e, -1, -1, 1]);
      else { if (rec[4] === 1) { rec[2] = t; rec[3] = e; } rec[4]++; }
    }
  }
  const nb = new Int32Array(triCount * 3).fill(-1);
  for (const rec of edgeMap.values()) {
    if (rec[4] !== 2) continue;
    nb[rec[0] * 3 + rec[1]] = rec[2];
    nb[rec[2] * 3 + rec[3]] = rec[0];
  }

  lap('adjacency');
  // 1. Flat facets: connected coplanar triangles.
  const facetOf = new Int32Array(triCount).fill(-1);
  const facets = [];
  const planeTol = diag * 1e-5;
  for (let t = 0; t < triCount; t++) {
    if (!ok[t] || facetOf[t] >= 0) continue;
    const f = facets.length;
    const n0 = tn(t), p0 = pt(T[t * 3]);
    const tris = [t];
    const stack = [t];
    facetOf[t] = f;
    let area = 0;
    const ns = [0, 0, 0];
    while (stack.length) {
      const s = stack.pop();
      area += A[s];
      ns[0] += N[s * 3] * A[s]; ns[1] += N[s * 3 + 1] * A[s]; ns[2] += N[s * 3 + 2] * A[s];
      for (let e = 0; e < 3; e++) {
        const u = nb[s * 3 + e];
        if (u < 0 || !ok[u] || facetOf[u] >= 0) continue;
        if (dot(tn(u), n0) < FACET_COS) continue;
        let flat = true;
        for (let k = 0; k < 3 && flat; k++) flat = Math.abs(dot(sub(pt(T[u * 3 + k]), p0), n0)) < planeTol;
        if (!flat) continue;
        facetOf[u] = f;
        tris.push(u);
        stack.push(u);
      }
    }
    facets.push({ tris, n: norm(ns), area, verts: null });
  }
  const facetVerts = (f) => {
    const fc = facets[f];
    if (!fc.verts) {
      const s = new Set();
      for (const t of fc.tris) { s.add(T[t * 3]); s.add(T[t * 3 + 1]); s.add(T[t * 3 + 2]); }
      fc.verts = [...s];
    }
    return fc.verts;
  };

  const fadj = facets.map(() => new Map());
  for (let t = 0; t < triCount; t++) {
    if (!ok[t]) continue;
    for (let e = 0; e < 3; e++) {
      const u = nb[t * 3 + e];
      if (u < 0) continue;
      const fa = facetOf[t], fb = facetOf[u];
      if (fa === fb || fadj[fa].has(fb)) continue;
      const ang = Math.acos(clamp(dot(facets[fa].n, facets[fb].n), -1, 1)) / DEG;
      fadj[fa].set(fb, ang);
      fadj[fb].set(fa, ang);
    }
  }

  lap('facets');
  const faceOfFacet = new Int32Array(facets.length).fill(-1);
  const faces = [];

  // 2. Cylinders.
  function fitCylinder(region, axis, step) {
    const [u, w] = basis(axis);
    const vs = new Set();
    for (const f of region) for (const id of facetVerts(f)) vs.add(id);
    const xs = [], ys = [];
    let hmin = Infinity, hmax = -Infinity;
    for (const id of vs) {
      const p = pt(id);
      xs.push(dot(p, u)); ys.push(dot(p, w));
      const h = dot(p, axis);
      hmin = Math.min(hmin, h); hmax = Math.max(hmax, h);
    }
    const c = fitCircle2D(xs, ys);
    // Tessellation vertices sit on the circle; points added by booleans sit on a facet, at most one
    // sagitta inside. Anything looser (e.g. a short piece of a fillet ring) is not a cylinder.
    const sagitta = 1 - Math.cos((step * DEG) / 2);
    if (!c || c.maxErr > c.r * (1.5 * sagitta + 2e-4) + diag * 1e-7) return null;
    // A real cylinder is long compared with one facet's width; a strip cut across a fillet ring is not.
    const chords = region.map((f) => {
      const ps = facetVerts(f).map((id) => { const p = pt(id); return [dot(p, u), dot(p, w)]; });
      let m = 0;
      for (let i = 0; i < ps.length; i++) for (let j = i + 1; j < ps.length; j++) m = Math.max(m, Math.hypot(ps[i][0] - ps[j][0], ps[i][1] - ps[j][1]));
      return m;
    }).sort((a, b) => a - b);
    const chord = chords[chords.length >> 1];
    if (hmax - hmin < 6 * chord) return null;
    // Normals must actually turn around the axis.
    const angs = region.map((f) => Math.atan2(dot(facets[f].n, w), dot(facets[f].n, u))).sort((a, b) => a - b);
    let gap = angs[0] + 2 * Math.PI - angs[angs.length - 1];
    for (let i = 1; i < angs.length; i++) gap = Math.max(gap, angs[i] - angs[i - 1]);
    const cover = 2 * Math.PI - gap;
    if (cover < 30 * DEG) return null;
    // Area must match a cylinder patch (radius x angle x length); slivers along fillets fall far short.
    const area = region.reduce((s, f) => s + facets[f].area, 0);
    if (area < 0.5 * c.r * cover * (hmax - hmin)) return null;
    const mid = (hmin + hmax) / 2;
    return {
      type: 'cylinder',
      facets: region,
      axis,
      center: add(add(scale(u, c.cx), scale(w, c.cy)), scale(axis, mid)),
      radius: c.r,
      height: hmax - hmin,
      area,
    };
  }

  // Axes already tried (and failed) from each facet, so a strip isn't re-searched from all its members.
  const failed = new Map();
  const triedAxis = (f, axis) => (failed.get(f) || []).some((a) => Math.abs(dot(a, axis)) > 0.9998);

  function tryCylinder(f) {
    const nf = facets[f].n;
    const maxArea = facets[f].area * 50;
    let tries = 0;
    for (const [g, ang] of fadj[f]) {
      if (ang < 0.3 || ang > SMOOTH_DEG || faceOfFacet[g] >= 0) continue;
      if (++tries > 4) break;
      const axis = norm(cross(nf, facets[g].n));
      if (triedAxis(f, axis)) continue;
      // A tessellated cylinder turns by the same small angle from facet to facet. Requiring that
      // (and similar facet sizes) stops the search from leaking into tangent fillets and flat faces.
      const step = ang;
      const region = [f];
      const seen = new Set(region);
      const stack = [f];
      while (stack.length && region.length < 20000) {
        const h = stack.pop();
        for (const [k, a2] of fadj[h]) {
          if (seen.has(k) || faceOfFacet[k] >= 0) continue;
          if (Math.abs(a2 - step) > Math.max(0.3, 0.35 * step)) continue;
          if (facets[k].area > maxArea) continue;
          if (Math.abs(dot(facets[k].n, axis)) > AXIS_TOL) continue;
          seen.add(k);
          region.push(k);
          stack.push(k);
        }
      }
      const fit = region.length >= 6 ? fitCylinder(region, axis, step) : null;
      if (fit) return fit;
      for (const k of region) {
        if (!failed.has(k)) failed.set(k, []);
        failed.get(k).push(axis);
      }
    }
    return null;
  }

  const bySize = facets.map((_, i) => i).sort((a, b) => facets[a].area - facets[b].area);
  for (const f of bySize) {
    if (faceOfFacet[f] >= 0) continue;
    const cyl = tryCylinder(f);
    if (!cyl) continue;
    const id = faces.length;
    faces.push(cyl);
    for (const g of cyl.facets) faceOfFacet[g] = id;
  }

  lap('cylinders');
  // 3. Planes: a flat facet that isn't just one small step of a curved surface.
  for (let f = 0; f < facets.length; f++) {
    if (faceOfFacet[f] >= 0) continue;
    let smooth = 0, biggest = 0;
    for (const [g, ang] of fadj[f]) {
      if (ang >= SMOOTH_DEG || faceOfFacet[g] >= 0) continue;
      smooth++;
      biggest = Math.max(biggest, facets[g].area);
    }
    if (smooth === 0 || facets[f].area >= 4 * biggest) {
      faceOfFacet[f] = faces.length;
      faces.push({ type: 'plane', facets: [f], normal: facets[f].n, point: pt(T[facets[f].tris[0] * 3]), area: facets[f].area });
    }
  }

  // 4. Everything else: smooth regions (fillets, cones, spheres...).
  for (let f = 0; f < facets.length; f++) {
    if (faceOfFacet[f] >= 0) continue;
    const id = faces.length;
    const region = [f];
    const stack = [f];
    faceOfFacet[f] = id;
    while (stack.length) {
      const h = stack.pop();
      for (const [k, ang] of fadj[h]) {
        if (faceOfFacet[k] >= 0 || ang >= SMOOTH_DEG) continue;
        faceOfFacet[k] = id;
        region.push(k);
        stack.push(k);
      }
    }
    faces.push({ type: 'surface', facets: region, area: region.reduce((s, g) => s + facets[g].area, 0) });
  }

  const triFace = new Int32Array(triCount).fill(-1);
  for (let t = 0; t < triCount; t++) if (ok[t]) triFace[t] = faceOfFacet[facetOf[t]];
  for (const face of faces) {
    const tris = [];
    for (const f of face.facets) for (const t of facets[f].tris) tris.push(t);
    face.tris = Int32Array.from(tris);
    delete face.facets;
  }

  lap('planes+surfaces');
  // ---------- edges ----------
  const groups = new Map();
  for (let t = 0; t < triCount; t++) {
    if (!ok[t]) continue;
    for (let e = 0; e < 3; e++) {
      const u = nb[t * 3 + e];
      const fa = triFace[t], fb = u >= 0 ? triFace[u] : -1;
      if (u >= 0 && (fa === fb || u < t)) continue;
      const key = fa < fb ? `${fa}|${fb}` : `${fb}|${fa}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push([T[t * 3 + e], T[t * 3 + (e + 1) % 3]]);
    }
  }

  const edges = [];
  for (const segs of groups.values()) {
    for (const chain of buildChains(segs)) {
      for (const part of splitAtCorners(chain, pt)) {
        const info = classifyChain(part.ids.map(pt), part.closed, diag);
        if (info) edges.push({ ...info, ids: part.ids });
      }
    }
  }

  lap('edges');
  const vertMap = new Map();
  for (const e of edges) {
    if (e.closed) continue;
    for (const id of [e.ids[0], e.ids[e.ids.length - 1]]) {
      if (!vertMap.has(id)) vertMap.set(id, { p: pt(id) });
    }
  }

  return {
    timing,
    mesh,
    diag,
    P,
    T,
    triFace,
    faces: faces.map((f) => ({ kind: 'face', ...f })),
    edges: edges.map((e) => ({ kind: 'edge', ...e })),
    vertices: [...vertMap.values()].map((vx) => ({ kind: 'vertex', ...vx })),
  };
}

function buildChains(segs) {
  const adj = new Map();
  segs.forEach(([a, b], i) => {
    if (!adj.has(a)) adj.set(a, []);
    if (!adj.has(b)) adj.set(b, []);
    adj.get(a).push(i);
    adj.get(b).push(i);
  });
  const used = new Uint8Array(segs.length);
  const walk = (start, first) => {
    const ids = [start];
    let cur = start, s = first;
    while (s >= 0 && !used[s]) {
      used[s] = 1;
      const [a, b] = segs[s];
      cur = a === cur ? b : a;
      ids.push(cur);
      const list = adj.get(cur);
      if (list.length !== 2) break;
      s = list[0] === s ? list[1] : list[0];
    }
    return ids;
  };
  const chains = [];
  for (const [vtx, list] of adj) {
    if (list.length === 2) continue;
    for (const s of list) if (!used[s]) chains.push({ ids: walk(vtx, s), closed: false });
  }
  for (let s = 0; s < segs.length; s++) {
    if (used[s]) continue;
    const ids = walk(segs[s][0], s);
    if (ids.length > 2 && ids[ids.length - 1] === ids[0]) ids.pop();
    chains.push({ ids, closed: true });
  }
  return chains;
}

function splitAtCorners(chain, pt) {
  const { ids, closed } = chain;
  const n = ids.length;
  if (n < 3) return [chain];
  const turn = (i) => {
    const a = pt(ids[(i - 1 + n) % n]), b = pt(ids[i]), c = pt(ids[(i + 1) % n]);
    const d1 = norm(sub(b, a)), d2 = norm(sub(c, b));
    return Math.acos(clamp(dot(d1, d2), -1, 1)) / DEG;
  };
  const corners = [];
  for (let i = closed ? 0 : 1; i < (closed ? n : n - 1); i++) if (turn(i) > CORNER_DEG) corners.push(i);
  if (!corners.length) return [chain];
  let seq = ids;
  if (closed) {
    const k = corners[0];
    seq = [...ids.slice(k), ...ids.slice(0, k), ids[k]];
    const shift = (i) => (i - k + n) % n;
    corners.splice(0, corners.length, ...corners.map(shift).filter((i) => i > 0), seq.length - 1);
  } else {
    corners.push(n - 1);
  }
  const parts = [];
  let start = 0;
  for (const c of corners) {
    if (c > start) parts.push({ ids: seq.slice(start, c + 1), closed: false });
    start = c;
  }
  return parts;
}

function classifyChain(pts, closed, diag) {
  const n = pts.length;
  if (n < 2) return null;
  let polyLen = 0;
  for (let i = 1; i < n; i++) polyLen += dist(pts[i - 1], pts[i]);
  if (closed) polyLen += dist(pts[n - 1], pts[0]);
  const base = { closed, pts };

  if (!closed) {
    const a = pts[0], b = pts[n - 1];
    const L = dist(a, b);
    if (L > 0) {
      const d = scale(sub(b, a), 1 / L);
      let dev = 0;
      for (const p of pts) { const r = sub(p, a); dev = Math.max(dev, len(sub(r, scale(d, dot(r, d))))); }
      if (dev <= 1e-4 * L + diag * 1e-7) return { ...base, type: 'line', dir: d, length: L };
    }
  }
  if (n >= 3) {
    const c = scale(pts.reduce((s, p) => add(s, p), [0, 0, 0]), 1 / n);
    let ns = [0, 0, 0];
    for (let i = 0; i < (closed ? n : n - 1); i++) ns = add(ns, cross(sub(pts[i], c), sub(pts[(i + 1) % n], c)));
    if (len(ns) > 0) {
      const nrm = norm(ns);
      let flat = 0, ext = 0;
      for (const p of pts) { flat = Math.max(flat, Math.abs(dot(sub(p, c), nrm))); ext = Math.max(ext, dist(p, c)); }
      if (flat <= 1e-3 * ext + diag * 1e-7) {
        const [u, w] = basis(nrm);
        const fit = fitCircle2D(pts.map((p) => dot(p, u)), pts.map((p) => dot(p, w)));
        if (fit && fit.maxErr <= 0.01 * fit.r + diag * 1e-7) {
          const center = add(add(scale(u, fit.cx), scale(w, fit.cy)), scale(nrm, dot(c, nrm)));
          let sweep = 0;
          for (let i = 1; i < n; i++) {
            const r1 = norm(sub(pts[i - 1], center)), r2 = norm(sub(pts[i], center));
            sweep += Math.acos(clamp(dot(r1, r2), -1, 1));
          }
          const full = closed || sweep > 2 * Math.PI - 1e-3;
          return {
            ...base,
            type: full ? 'circle' : 'arc',
            center,
            radius: fit.r,
            normal: nrm,
            sweep: full ? 2 * Math.PI : sweep,
            length: full ? 2 * Math.PI * fit.r : fit.r * sweep,
          };
        }
      }
    }
  }
  return { ...base, type: 'curve', length: polyLen };
}

// ---------- closest points between entities ----------

function closestPtPointSegment(p, a, b) {
  const ab = sub(b, a);
  const l2 = dot(ab, ab);
  const t = l2 > 0 ? clamp(dot(sub(p, a), ab) / l2, 0, 1) : 0;
  return add(a, scale(ab, t));
}

function closestPtPointTriangle(p, a, b, c) {
  const ab = sub(b, a), ac = sub(c, a), ap = sub(p, a);
  const d1 = dot(ab, ap), d2 = dot(ac, ap);
  if (d1 <= 0 && d2 <= 0) return a;
  const bp = sub(p, b);
  const d3 = dot(ab, bp), d4 = dot(ac, bp);
  if (d3 >= 0 && d4 <= d3) return b;
  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) return add(a, scale(ab, d1 / (d1 - d3)));
  const cp = sub(p, c);
  const d5 = dot(ab, cp), d6 = dot(ac, cp);
  if (d6 >= 0 && d5 <= d6) return c;
  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) return add(a, scale(ac, d2 / (d2 - d6)));
  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) return add(b, scale(sub(c, b), (d4 - d3) / ((d4 - d3) + (d5 - d6))));
  const den = 1 / (va + vb + vc);
  return add(a, add(scale(ab, vb * den), scale(ac, vc * den)));
}

function closestSegSeg(p1, q1, p2, q2) {
  const d1 = sub(q1, p1), d2 = sub(q2, p2), r = sub(p1, p2);
  const a = dot(d1, d1), e = dot(d2, d2), f = dot(d2, r);
  let s, t;
  if (a <= 1e-300 && e <= 1e-300) { s = 0; t = 0; }
  else if (a <= 1e-300) { s = 0; t = clamp(f / e, 0, 1); }
  else {
    const c = dot(d1, r);
    if (e <= 1e-300) { t = 0; s = clamp(-c / a, 0, 1); }
    else {
      const b = dot(d1, d2);
      const den = a * e - b * b;
      s = den !== 0 ? clamp((b * f - c * e) / den, 0, 1) : 0;
      t = (b * s + f) / e;
      if (t < 0) { t = 0; s = clamp(-c / a, 0, 1); }
      else if (t > 1) { t = 1; s = clamp((b - c) / a, 0, 1); }
    }
  }
  return [add(p1, scale(d1, s)), add(p2, scale(d2, t))];
}

function segTriIntersect(p, q, a, b, c) {
  const dir = sub(q, p), e1 = sub(b, a), e2 = sub(c, a);
  const h = cross(dir, e2);
  const det = dot(e1, h);
  if (Math.abs(det) < 1e-300) return null;
  const inv = 1 / det, s = sub(p, a);
  const u = inv * dot(s, h);
  if (u < 0 || u > 1) return null;
  const qv = cross(s, e1);
  const v = inv * dot(dir, qv);
  if (v < 0 || u + v > 1) return null;
  const t = inv * dot(e2, qv);
  if (t < 0 || t > 1) return null;
  return add(p, scale(dir, t));
}

function segTri(s, t) {
  const hit = segTriIntersect(s[0], s[1], t[0], t[1], t[2]);
  if (hit) return [hit, hit];
  let best = null, bd = Infinity;
  const consider = (p, q) => { const d = dist2(p, q); if (d < bd) { bd = d; best = [p, q]; } };
  consider(s[0], closestPtPointTriangle(s[0], t[0], t[1], t[2]));
  consider(s[1], closestPtPointTriangle(s[1], t[0], t[1], t[2]));
  for (let i = 0; i < 3; i++) { const [p, q] = closestSegSeg(s[0], s[1], t[i], t[(i + 1) % 3]); consider(p, q); }
  return best;
}

function closestPrims(a, b) {
  if (a.length > b.length) { const [q, p] = closestPrims(b, a); return [p, q]; }
  if (a.length === 1) {
    if (b.length === 1) return [a[0], b[0]];
    if (b.length === 2) return [a[0], closestPtPointSegment(a[0], b[0], b[1])];
    return [a[0], closestPtPointTriangle(a[0], b[0], b[1], b[2])];
  }
  if (a.length === 2) return b.length === 2 ? closestSegSeg(a[0], a[1], b[0], b[1]) : segTri(a, b);
  let best = null, bd = Infinity;
  for (let i = 0; i < 3; i++) {
    const [p, q] = segTri([a[i], a[(i + 1) % 3]], b);
    const d = dist2(p, q);
    if (d < bd) { bd = d; best = [p, q]; }
    const [q2, p2] = segTri([b[i], b[(i + 1) % 3]], a);
    const d2 = dist2(p2, q2);
    if (d2 < bd) { bd = d2; best = [p2, q2]; }
  }
  return best;
}

function boxOf(points) {
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (const p of points) for (let k = 0; k < 3; k++) { min[k] = Math.min(min[k], p[k]); max[k] = Math.max(max[k], p[k]); }
  return { min, max };
}

function buildBVH(prims) {
  const items = prims.map((pr) => { const b = boxOf(pr); return { pr, ...b, c: scale(add(b.min, b.max), 0.5) }; });
  const make = (list) => {
    const box = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
    for (const it of list) for (let k = 0; k < 3; k++) { box.min[k] = Math.min(box.min[k], it.min[k]); box.max[k] = Math.max(box.max[k], it.max[k]); }
    if (list.length <= 8) return { ...box, items: list };
    const ext = [0, 1, 2].map((k) => box.max[k] - box.min[k]);
    const k = ext.indexOf(Math.max(...ext));
    list.sort((x, y) => x.c[k] - y.c[k]);
    const mid = list.length >> 1;
    return { ...box, left: make(list.slice(0, mid)), right: make(list.slice(mid)) };
  };
  return make(items);
}

const boxGap2 = (x, y) => {
  let s = 0;
  for (let k = 0; k < 3; k++) { const d = Math.max(0, x.min[k] - y.max[k], y.min[k] - x.max[k]); s += d * d; }
  return s;
};
const boxSize = (x) => (x.max[0] - x.min[0]) + (x.max[1] - x.min[1]) + (x.max[2] - x.min[2]);

// Minimum distance between two prim BVHs: { d, p, q }.
export function minDistance(bvhA, bvhB) {
  let best = Infinity, pair = null;
  const stack = [[bvhA, bvhB]];
  while (stack.length) {
    const [x, y] = stack.pop();
    if (boxGap2(x, y) >= best) continue;
    if (x.items && y.items) {
      for (const i of x.items) for (const j of y.items) {
        if (boxGap2(i, j) >= best) continue;
        const [p, q] = closestPrims(i.pr, j.pr);
        const d = dist2(p, q);
        if (d < best) { best = d; pair = [p, q]; }
      }
      continue;
    }
    const splitX = !x.items && (y.items || boxSize(x) >= boxSize(y));
    const kids = splitX ? [[x.left, y], [x.right, y]] : [[x, y.left], [x, y.right]];
    kids.sort((m, n) => boxGap2(n[0], n[1]) - boxGap2(m[0], m[1])); // nearer pair popped first
    stack.push(...kids);
  }
  return pair ? { d: Math.sqrt(best), p: pair[0], q: pair[1] } : null;
}

// Primitive list (points / segments / triangles) for an entity, with a cached BVH.
export function entityBVH(ent, topo) {
  if (ent._bvh) return ent._bvh;
  let prims;
  if (ent.kind === 'vertex') prims = [[ent.p]];
  else if (ent.kind === 'edge') {
    prims = [];
    const n = ent.pts.length;
    for (let i = 0; i < n - 1; i++) prims.push([ent.pts[i], ent.pts[i + 1]]);
    if (ent.closed) prims.push([ent.pts[n - 1], ent.pts[0]]);
  } else {
    const { P, T } = topo;
    const pt = (id) => [P[id * 3], P[id * 3 + 1], P[id * 3 + 2]];
    prims = Array.from(ent.tris, (t) => [pt(T[t * 3]), pt(T[t * 3 + 1]), pt(T[t * 3 + 2])]);
  }
  ent._bvh = buildBVH(prims);
  return ent._bvh;
}
