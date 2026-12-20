import * as T from './three.module.min.js';

const scene = new T.Scene();
const camera = new T.OrthographicCamera();
const pitch = Math.PI / 7;
const verticalScale = Math.cos(pitch);
camera.position.set(0, Math.sin(pitch) * 1000, verticalScale * 1000);
camera.far = 2400;
camera.lookAt(0, 0, 0);

const view = {width: 0, height: 0, dpr: 1, dark: true, motion: true, hidden: true, mode: 'history', focus: -1};
const palette = (signals, deck, rail, grid, focus) => ({
  signals: new Map(Object.entries(signals).map(([status, color]) => [status, new T.Color(color)])),
  deck: new T.Color(deck),
  rail: new T.Color(rail),
  grid: new T.Color(grid),
  focus: new T.Color(focus),
});
const dark = palette({
  Running: 0x35d3f4, Completed: 0x3cddb0, Failed: 0xff788e, Stopped: 0xffbd65, Unknown: 0x42ceff,
}, 0x25394d, 0x3d5267, 0x60839e, 0xc3f4ff);
const light = palette({
  Running: 0x0086a9, Completed: 0x13876b, Failed: 0xc33154, Stopped: 0xa35d15, Unknown: 0x168be6,
}, 0xc4d4e2, 0xa9bbc9, 0x7491a6, 0x005a80);

const material = new T.MeshBasicMaterial({vertexColors: true});
const grid = new T.LineSegments(new T.BufferGeometry(), new T.LineBasicMaterial({
  vertexColors: true, transparent: true, depthWrite: false,
}));
scene.add(grid);

const matrix = new T.Matrix4();
const tint = new T.Color();
const geometry = makePrism();
const nextFrame = self.requestAnimationFrame
  ? callback => self.requestAnimationFrame(callback)
  : callback => self.setTimeout(() => callback(performance.now()), 16);
const cancelFrame = self.cancelAnimationFrame
  ? handle => self.cancelAnimationFrame(handle)
  : handle => self.clearTimeout(handle);

let renderer, gl, bars, details, layout;
let columns = [], ready = false, failed = false, layoutDirty = true;
let frame = null, lastTime = null;

function makePrism() {
  const corners = [
    [-.39, .5], [.39, .5], [.5, .39], [.5, -.39],
    [.39, -.5], [-.39, -.5], [-.5, -.39], [-.5, .39],
  ];
  const rings = [[0, .88], [.026, 1], [.962, 1], [1, .86]];
  const sides = [1, .76, .64, .67, .69, .72, .54, 1.28];
  const positions = [], colors = [], indices = [];
  function vertex(ring, corner, shade) {
    const [y, inset] = rings[ring];
    const [x, z] = corners[corner];
    positions.push(x * inset, y, z * inset);
    colors.push(shade, shade, shade);
  }
  for (let ring = 0; ring < rings.length - 1; ring++) {
    const [low, high] = [[.10, .23], [.18, .96], [1.32, 1.65]][ring];
    for (let side = 0; side < corners.length; side++) {
      const next = (side + 1) % corners.length;
      const base = positions.length / 3;
      vertex(ring, side, low * sides[side]);
      vertex(ring, next, low * sides[side] * .91);
      vertex(ring + 1, next, high * sides[side] * .91);
      vertex(ring + 1, side, high * sides[side]);
      indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
    }
  }
  const cap = positions.length / 3;
  for (let corner = 0; corner < corners.length; corner++) {
    vertex(3, corner, 1.16 - corners[corner][0] * .18);
  }
  for (let corner = 1; corner < corners.length - 1; corner++) {
    indices.push(cap, cap + corner, cap + corner + 1);
  }

  const mesh = new T.BufferGeometry();
  mesh.setAttribute('position', new T.Float32BufferAttribute(positions, 3));
  mesh.setAttribute('color', new T.Float32BufferAttribute(colors, 3));
  mesh.setIndex(indices);
  return mesh;
}

function instances(previous, needed) {
  if (previous && previous.instanceMatrix.count >= needed) return previous;
  if (previous) {
    scene.remove(previous);
    previous.dispose();
  }
  const capacity = Math.max(1, 2 ** Math.ceil(Math.log2(Math.max(1, needed))));
  const mesh = new T.InstancedMesh(geometry, material, capacity);
  mesh.instanceMatrix.setUsage(T.DynamicDrawUsage);
  mesh.setColorAt(0, tint);
  mesh.instanceColor.setUsage(T.DynamicDrawUsage);
  mesh.frustumCulled = false;
  scene.add(mesh);
  return mesh;
}

function place(mesh, index, x, y, z, width, height, depth, color, shear = .62) {
  // The shear exposes the side face while preserving the projected slot center.
  matrix.set(width, 0, depth * shear, x, 0, height, 0, y, 0, 0, depth, z, 0, 0, 0, 1);
  mesh.setMatrixAt(index, matrix);
  mesh.setColorAt(index, color);
}

function rebuildLayout() {
  const {width, height, dpr, mode} = view;
  const count = columns.length;
  const half = width / 2;
  const slot = width / Math.max(1, count);
  const depth = Math.min(28, slot * .37, height * .22);
  const floorInset = Math.min(24, height * .23);
  const floor = (floorInset - height / 2) / verticalScale;
  if (width !== layout?.width || height !== layout.height || dpr !== layout.dpr) {
    camera.left = -half;
    camera.right = half;
    camera.top = height / 2;
    camera.bottom = -height / 2;
    camera.updateProjectionMatrix();
    renderer.setDrawingBufferSize(width, height, dpr);
  }
  layout = {
    width, height, dpr, half, slot, depth, floor,
    barWidth: Math.min(70, slot * .60),
    deckWidth: Math.min(86, slot * .77),
    barHeight: (height - floorInset - Math.min(12, height * .12) - depth * Math.sin(pitch) / 2) / verticalScale,
  };

  bars = instances(bars, count * (mode === 'tasks' ? 12 : 2));
  details = instances(details, count * 5);
  const colors = [], vertices = [];
  const gridColor = (view.dark ? dark : light).grid;
  const floorY = floor - Math.min(1.4, height * .025);
  function line(x1, z1, x2, z2, opacity) {
    vertices.push(x1, floorY, z1, x2, floorY, z2);
    for (let end = 0; end < 2; end++) colors.push(gridColor.r, gridColor.g, gridColor.b, opacity);
  }

  if (count) {
    const edge = Math.min(8, slot * .12);
    const front = depth * .82, back = -front;
    line(-half + edge, front, half - edge, front, .49);
    line(-half + edge, back, half - edge, back, .29);
    for (let index = 1; index < count; index++) {
      const x = index * slot - half;
      line(x, back, x, front, .30);
    }
    if (mode === 'stages' && count > 1) {
      const z = -depth * .14;
      line(slot / 2 - half, z, half - slot / 2, z, .76);
      const arrow = Math.min(5, slot * .085);
      for (let index = 1; index < count && slot >= 16; index++) {
        const x = index * slot - half + arrow / 2;
        line(x - arrow, z - arrow, x, z, .87);
        line(x - arrow, z + arrow, x, z, .87);
      }
    }
  }
  grid.geometry.dispose();
  grid.geometry = new T.BufferGeometry();
  grid.geometry.setAttribute('position', new T.Float32BufferAttribute(vertices, 3));
  grid.geometry.setAttribute('color', new T.Float32BufferAttribute(colors, 4));
  grid.visible = count > 0;
  layoutDirty = false;
}

function approach(current, target, easing) {
  const next = current + (target - current) * easing;
  return Math.abs(next - target) < .002 ? target : next;
}

function updateInstances(easing) {
  const {half, slot, depth, floor, barWidth, deckWidth, barHeight} = layout;
  const {signals, deck, rail, focus} = view.dark ? dark : light;
  const thickness = Math.min(1.5, depth * .19);
  const trackWidth = Math.min(deckWidth * .76, barWidth);
  const trackZ = depth * .64;
  let barsUsed = 0, detailsUsed = 0, moving = false;

  for (let index = 0; index < columns.length; index++) {
    const column = columns[index];
    const focused = index === view.focus ? 1 : 0;
    column.shownValue = approach(column.shownValue, column.value, easing);
    column.emphasis = approach(column.emphasis, focused, easing);
    if (column.progress !== null) {
      column.shownProgress = approach(column.shownProgress, column.progress, easing);
    }
    moving ||= column.shownValue !== column.value || column.emphasis !== focused ||
      column.shownProgress !== column.progress;

    const x = (index + .5) * slot - half;
    const signal = signals.get(column.status) || signals.get('Unknown');
    const accent = column.active ? .32 : 0;
    const emphasis = column.emphasis;
    if (column.shownValue > 0 && column.failedPart > 0 && column.failedPart < 1) {
      const total = column.shownValue * barHeight;
      const ok = total * (1-column.failedPart);
      place(bars,barsUsed++,x,floor,0,barWidth,ok,depth,signals.get('Completed'));
      place(bars,barsUsed++,x,floor+ok,0,barWidth,total-ok,depth,signals.get('Failed'));
    } else if (column.shownValue > 0) {
      const layers = column.layers;
      const tierHeight = column.shownValue * barHeight / layers;
      for (let j=0; j<layers; j++) {
        const selected = view.mode === 'tasks' && j === column.tier;
        const lift = selected ? emphasis : 0;
        tint.copy(signal).lerp(focus, lift*.63).multiplyScalar(.58+.48*(j+1)/layers+accent*.2+emphasis*.18);
        place(bars, barsUsed++, x, floor + tierHeight*j, lift*depth*.36,
          barWidth*(1+lift*.13), tierHeight*(layers>1 ? .76 : 1), depth, tint);
      }
    }

    tint.copy(deck).lerp(signal, accent + emphasis * .42);
    place(details, detailsUsed++, x, floor - thickness, 0, deckWidth, thickness, depth * 1.18, tint);

    if (column.progress !== null) {
      place(details, detailsUsed++, x, floor - thickness, trackZ, trackWidth, thickness, thickness * 2.1, rail, 0);
      const fill = trackWidth * column.shownProgress;
      if (fill > 0) {
        place(details, detailsUsed++, x - (trackWidth - fill) / 2, floor - thickness, trackZ + thickness * .34,
          fill, thickness * 1.2, thickness * 1.8, signal, 0);
      }
    } else {
      tint.copy(signal).lerp(deck, column.active ? .06 : .28);
      place(details, detailsUsed++, x, floor - thickness, trackZ,
        Math.min(trackWidth, column.active ? 17 : 8), thickness, thickness * 1.6, tint, 0);
    }

    if (emphasis > 0) {
      const mark = Math.min(9, deckWidth * .16);
      const distance = (deckWidth - mark) / 2;
      tint.copy(deck).lerp(focus, emphasis);
      place(details, detailsUsed++, x - distance, floor, trackZ, mark, thickness, thickness, tint, 0);
      place(details, detailsUsed++, x + distance, floor, trackZ, mark, thickness, thickness, tint, 0);
    }
  }

  for (const [mesh, count] of [[bars, barsUsed], [details, detailsUsed]]) {
    mesh.count = count;
    mesh.instanceMatrix.needsUpdate = true;
    mesh.instanceColor.needsUpdate = true;
  }
  return moving;
}

function visible() {
  return !view.hidden && view.width > 0 && view.height > 0;
}

function stop() {
  if (frame !== null) cancelFrame(frame);
  frame = lastTime = null;
}

function fallback() {
  if (failed) return;
  failed = true;
  stop();
  self.postMessage('fallback');
}

function draw(now) {
  frame = null;
  if (!visible() || failed) return;
  try {
    if (layoutDirty) rebuildLayout();
    const elapsed = lastTime === null ? 16 : Math.max(1, Math.min(48, now - lastTime));
    const moving = updateInstances(view.motion ? 1 - Math.exp(-elapsed / 37) : 1);
    renderer.render(scene, camera);
    if (gl.isContextLost()) return fallback();
    if (!ready) {
      ready = true;
      self.postMessage('ready');
    }
    lastTime = moving ? now : null;
    if (moving) frame = nextFrame(draw);
  } catch {
    fallback();
  }
}

function fraction(value) {
  return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
}

function updateColumns(next, sameMode) {
  let dirty = next.length !== columns.length;
  layoutDirty ||= dirty;
  columns = next.map(({id, value, status, progress, active, layers=1, tier=-1, failedPart=0}, index) => {
    const before = sameMode && columns[index]?.id === id ? columns[index] : null;
    value = fraction(value);
    progress = Number.isFinite(progress) ? fraction(progress) : null;
    active = Boolean(active);
    dirty ||= !before || before.layers !== layers || before.tier !== tier || before.failedPart !== failedPart ||
      before.value !== value || before.status !== status ||
      before.progress !== progress || before.active !== active;
    return {
      id, value, status, progress, active, layers, tier, failedPart,
      shownValue: before?.shownValue ?? value,
      shownProgress: progress === null ? null : before?.shownProgress ?? progress,
      emphasis: before?.emphasis ?? 0,
    };
  });
  return dirty;
}

self.onmessage = ({data}) => {
  if (failed) return;
  if (data.canvas && !renderer) {
    try {
      const options = {alpha: true, antialias: true, powerPreference: 'low-power'};
      gl = data.canvas.getContext('webgl2', options);
      if (!gl) return fallback();
      data.canvas.addEventListener('webglcontextlost', fallback);
      renderer = new T.WebGLRenderer({canvas: data.canvas, context: gl, ...options});
      renderer.setClearColor(0x000000, 0);
    } catch {
      return fallback();
    }
  }
  if (!renderer) return;

  let dirty = false;
  const wasVisible = visible();
  const oldMode = view.mode;
  for (const key of Object.keys(view)) {
    if (!(key in data) || data[key] === view[key]) continue;
    view[key] = data[key];
    dirty = true;
    if (key !== 'hidden' && key !== 'focus' && key !== 'motion') layoutDirty = true;
  }
  if (data.columns) dirty = updateColumns(data.columns, view.mode === oldMode) || dirty;
  if (!visible() || !wasVisible || !view.motion || view.mode !== oldMode) {
    for (const [index, column] of columns.entries()) {
      column.shownValue = column.value;
      column.shownProgress = column.progress;
      column.emphasis = index === view.focus ? 1 : 0;
    }
  }
  if (!visible()) return stop();
  if (!ready) draw(performance.now());
  else if (dirty && frame === null) frame = nextFrame(draw);
};
