# Sculta Live

A live 3D viewer for watching a Sculta model take shape. Every `.glb` that lands in
`models\` shows up as a step in the timeline, and the viewer jumps to the newest one
while keeping your camera angle.

## Start it

From this folder:

```powershell
pwsh -NoProfile -ExecutionPolicy Bypass -File .\serve.ps1
```

Then open <http://localhost:8765>. Stop it with Ctrl+C. It listens on localhost only.
Options: `-Port 9000`, `-Models D:\some\other\folder`.

In the Claude desktop app, a `sculta-live` entry in `.claude\launch.json` (command `pwsh`, the
arguments above with the full path to `serve.ps1`, port 8765) starts it in the browser pane.

## Feeding it steps

Export one `.glb` per modeling step into a project subfolder, numbered so the names read in order:

```
models\<project>\01-base.glb
models\<project>\02-fillets.glb
models\<project>\03-holes.glb
```

- CLI: `sculta eval --strict --out models\<project>\03-holes.glb script.sculta`
  (add `--scene` to keep every part, not only the last one).
- MCP: `eval` / `export` with an absolute path into `models\<project>\`.
- Optional: save the Sculta output next to it as `03-holes.txt` and the viewer shows it as that step's log.
- Re-exporting a file under the same name updates it in place and moves it to the end of the timeline.

## Controls

| Key | Does |
|---|---|
| Drag / right-drag / wheel | Orbit / pan / zoom |
| `F` | Frame the model |
| `E` | Sharp-edge outlines |
| `W` | Wireframe |
| `G` | Ground grid |
| `L` | Live: follow each new step (clicking an older step pauses it) |
| `M` | Measure on/off |
| `Esc` | Clear the measurement |
| `↑` / `↓` | Previous / next step |

Sizes are shown in Sculta's axes (X × Y × Z, Z up). Multi-part files get show/hide checkboxes per part.

## Measuring

Works like Onshape's measure tool. Hover to preview (orange highlight plus a tooltip, e.g.
"Cylindrical face · Ø17.50 mm"), click to select (blue), click again to deselect, click empty
space or press `Esc` to clear. Dragging still orbits, so it never gets in the way.

| You pick | Panel shows |
|---|---|
| A cylindrical face (hole, pin, outside wall) | Diameter, radius, length, area |
| A circular edge / arc | Diameter, radius, circumference (arc: arc length and angle) |
| A straight edge | Length |
| A flat or curved face | Area |
| A corner | X, Y, Z position |
| Any two items | Minimum distance and its ΔX, ΔY, ΔZ |
| Two holes / circles / corners | Center to center distance (dashed line) |
| Two parallel flat faces | Plane to plane distance (e.g. pocket depth) |
| A flat face + a corner or circle | Normal distance from the face |
| Two faces / edges / axes | Angle |
| 3+ faces or edges | Total area / total length |

Pick the unit from the **Units** box in the toolbar: mm, cm, m, in or ft. It also changes the
sidebar sizes and is remembered between visits.

How it works: the `.glb` only has triangles, so `web\topology.js` rebuilds CAD faces from them
(coplanar triangles become planes, facets that turn evenly around one axis and sit on one circle
become cylinders, the rest become curved faces), then edges between faces and their corners.
Cylinders and circles are fitted to the mesh vertices, so diameters are exact for Sculta's
tessellation. It runs about half a second after each model loads.

## Files

- `serve.ps1`: the server (PowerShell 7, no other dependencies).
- `web\`: the viewer. three.js 0.170 and three-mesh-bvh 0.8.3 come from the jsDelivr CDN, so the
  page needs internet. `measure.js` is the measure tool, `topology.js` the face/edge rebuild.
- `models\`: where step files go. Its contents stay out of git (see `.gitignore`).
