// Infinite Gallery
// An endless 3D field of photos. Space is split into cubes ("chunks"); each
// chunk always gets the same photos from a seeded random generator, so the
// world is infinite but stable. Only chunks inside the camera's view exist.

import * as THREE from 'three';

const V = '1'; // cache-busting version for data and photos
const CHUNK = 5; // size of one chunk in world units
const PER_CHUNK = 2; // photos per chunk
const FAR = 18; // how far ahead photos are visible
const NEAR_FADE = [0.25, 1.4]; // photos fade out as they pass the camera
const START = new THREE.Vector3(0, 0, 0);

const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

const canvas = document.getElementById('stage');
const hint = document.getElementById('hint');

// ---------- Renderer, scene, camera ----------
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
renderer.setClearColor(0x000000, 1);
renderer.outputColorSpace = THREE.SRGBColorSpace;

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(55, 1, 0.05, FAR + CHUNK);
camera.position.copy(START);

function resize() {
  const w = window.innerWidth;
  const h = window.innerHeight;
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.fov = w < h ? 68 : 55; // a wider lens on portrait phones
  camera.updateProjectionMatrix();
}
window.addEventListener('resize', resize);
resize();

// ---------- Photos ----------
const photos = await fetch(`photos.json?v=${V}`).then((r) => r.json());
const N = photos.length;

const loader = new THREE.TextureLoader();
const textures = new Map(); // photo index -> { tex, ready }
const blank = new THREE.DataTexture(new Uint8Array([18, 18, 18, 255]), 1, 1);
blank.needsUpdate = true;
const maxAniso = Math.min(4, renderer.capabilities.getMaxAnisotropy());

function textureFor(i) {
  let entry = textures.get(i);
  if (!entry) {
    entry = { tex: null, ready: false };
    textures.set(i, entry);
    const src = photos[i].src.replace('photos/', 'photos/thumbs/');
    loader.load(`${src}?v=${V}`, (tex) => {
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.anisotropy = maxAniso;
      entry.tex = tex;
      entry.ready = true;
    });
  }
  return entry;
}

// ---------- Rounded photo card material ----------
const geometry = new THREE.PlaneGeometry(1, 1);
const vertexShader = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;
const fragmentShader = /* glsl */ `
  uniform sampler2D uMap;
  uniform vec2 uSize;
  uniform float uRadius;
  uniform float uOpacity;
  uniform float uLoaded;
  varying vec2 vUv;
  void main() {
    vec2 p = (vUv - 0.5) * uSize;
    vec2 q = abs(p) - (uSize * 0.5 - uRadius);
    float d = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - uRadius;
    float aa = fwidth(d);
    float mask = 1.0 - smoothstep(-aa, aa, d);
    vec3 photo = texture2D(uMap, vUv).rgb;
    vec3 col = mix(vec3(0.006), photo, uLoaded);
    gl_FragColor = vec4(col, mask * uOpacity);
    #include <colorspace_fragment>
  }
`;

function makeCard(index, w, h) {
  const material = new THREE.ShaderMaterial({
    vertexShader,
    fragmentShader,
    transparent: true,
    depthWrite: false,
    uniforms: {
      uMap: { value: blank },
      uSize: { value: new THREE.Vector2(w, h) },
      uRadius: { value: Math.min(w, h) * 0.075 },
      uOpacity: { value: 0 },
      uLoaded: { value: 0 },
    },
  });
  const mesh = new THREE.Mesh(geometry, material);
  mesh.scale.set(w, h, 1);
  mesh.userData = { index, entry: textureFor(index), hover: 0, base: new THREE.Vector2(w, h) };
  return mesh;
}

// ---------- Seeded chunks ----------
function hash3(x, y, z) {
  let h = Math.imul(x | 0, 0x8da6b343) ^ Math.imul(y | 0, 0xd8163841) ^ Math.imul(z | 0, 0xcb1ab31f);
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
  h = Math.imul(h ^ (h >>> 12), 0x297a2d39);
  return (h ^ (h >>> 15)) >>> 0;
}
function rng(seed) {
  // mulberry32
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const chunks = new Map(); // "x,y,z" -> Group

function buildChunk(cx, cy, cz) {
  const group = new THREE.Group();
  const rand = rng(hash3(cx, cy, cz));
  for (let i = 0; i < PER_CHUNK; i++) {
    const index = Math.floor(rand() * N);
    const p = photos[index];
    const size = 1.1 + rand() * 1.1; // longest side, world units
    const aspect = p.w / p.h;
    const w = aspect >= 1 ? size : size * aspect;
    const h = aspect >= 1 ? size / aspect : size;
    const card = makeCard(index, w, h);
    card.position.set(
      (cx + rand()) * CHUNK,
      (cy + rand()) * CHUNK,
      (cz + rand()) * CHUNK
    );
    group.add(card);
  }
  scene.add(group);
  return group;
}

function dropChunk(key) {
  const group = chunks.get(key);
  group.children.forEach((m) => m.material.dispose());
  scene.remove(group);
  chunks.delete(key);
}

// Keep only the chunks that fall inside the camera's view (a widening pyramid).
const wanted = new Set();
function updateChunks() {
  wanted.clear();
  const tanY = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
  const tanX = tanY * camera.aspect;
  const czNear = Math.floor((camera.position.z + CHUNK) / CHUNK);
  const czFar = Math.floor((camera.position.z - FAR) / CHUNK);
  for (let cz = czNear; cz >= czFar; cz--) {
    const depth = Math.max(0, camera.position.z - cz * CHUNK);
    const hx = tanX * depth + CHUNK;
    const hy = tanY * depth + CHUNK;
    const x0 = Math.floor((camera.position.x - hx) / CHUNK);
    const x1 = Math.floor((camera.position.x + hx) / CHUNK);
    const y0 = Math.floor((camera.position.y - hy) / CHUNK);
    const y1 = Math.floor((camera.position.y + hy) / CHUNK);
    for (let cx = x0; cx <= x1; cx++) {
      for (let cy = y0; cy <= y1; cy++) {
        const key = `${cx},${cy},${cz}`;
        wanted.add(key);
        if (!chunks.has(key)) chunks.set(key, buildChunk(cx, cy, cz));
      }
    }
  }
  for (const key of chunks.keys()) if (!wanted.has(key)) dropChunk(key);
}

// ---------- Movement ----------
const vel = new THREE.Vector3();
const DAMP = 0.9; // inertia after you let go
let flying = null; // { from, to, t, dur } for intro and reset

function flyTo(target, dur = 1.6) {
  vel.set(0, 0, 0);
  if (reduceMotion) {
    camera.position.copy(target);
    return;
  }
  flying = { from: camera.position.clone(), to: target.clone(), t: 0, dur };
}
const easeInOut = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

// how many world units one screen pixel is worth at a typical viewing depth
function pxToWorld() {
  const depth = 6;
  return (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) * depth) / window.innerHeight;
}

let interacted = false;
function firstInteraction() {
  if (interacted) return;
  interacted = true;
  hint.classList.add('is-gone');
}

// pointer drag (mouse and one finger), pinch (two fingers)
const pointers = new Map();
let dragDist = 0;
let lastPinch = 0;
let lastMoveTime = 0;

canvas.addEventListener('pointerdown', (e) => {
  canvas.setPointerCapture(e.pointerId);
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (pointers.size === 1) dragDist = 0;
  if (pointers.size === 2) lastPinch = pinchDistance();
  flying = null;
  vel.x = vel.y = 0;
  canvas.classList.add('is-dragging');
});

canvas.addEventListener('pointermove', (e) => {
  const prev = pointers.get(e.pointerId);
  if (!prev) {
    hoverAt(e.clientX, e.clientY);
    return;
  }
  const dx = e.clientX - prev.x;
  const dy = e.clientY - prev.y;
  prev.x = e.clientX;
  prev.y = e.clientY;
  if (pointers.size === 1) {
    dragDist += Math.abs(dx) + Math.abs(dy);
    const k = pxToWorld();
    camera.position.x -= dx * k;
    camera.position.y += dy * k;
    // remember the speed so the space keeps gliding after release
    const now = performance.now();
    const dt = Math.max(8, now - lastMoveTime) / 16.67;
    lastMoveTime = now;
    vel.x = (-dx * k) / dt;
    vel.y = (dy * k) / dt;
    if (dragDist > 6) firstInteraction();
  } else if (pointers.size === 2) {
    const d = pinchDistance();
    vel.z -= (d - lastPinch) * 0.004;
    lastPinch = d;
    dragDist += 100;
    firstInteraction();
  }
});

function endPointer(e) {
  if (!pointers.has(e.pointerId)) return;
  pointers.delete(e.pointerId);
  if (pointers.size === 0) {
    canvas.classList.remove('is-dragging');
    if (performance.now() - lastMoveTime > 90) vel.x = vel.y = 0; // held still before release
    if (e.type === 'pointerup' && dragDist < 6) openAt(e.clientX, e.clientY);
  }
}
canvas.addEventListener('pointerup', endPointer);
canvas.addEventListener('pointercancel', endPointer);
canvas.addEventListener('pointerleave', () => canvas.classList.remove('is-over-photo'));

function pinchDistance() {
  const [a, b] = [...pointers.values()];
  return Math.hypot(a.x - b.x, a.y - b.y);
}

// wheel / trackpad: vertical scroll moves through, sideways scroll pans
canvas.addEventListener(
  'wheel',
  (e) => {
    e.preventDefault();
    flying = null;
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? window.innerHeight : 1;
    const dy = THREE.MathUtils.clamp(e.deltaY * unit, -120, 120);
    const dx = THREE.MathUtils.clamp(e.deltaX * unit, -120, 120);
    if (e.ctrlKey) {
      vel.z += dy * 0.006; // trackpad pinch
    } else {
      vel.z -= dy * 0.0016;
      vel.x += dx * 0.0012;
    }
    firstInteraction();
  },
  { passive: false }
);

// keyboard: arrows look around, W/S (or + / -) move through
const keys = new Set();
window.addEventListener('keydown', (e) => {
  if (viewer.open) return;
  const k = e.key.toLowerCase();
  if (['arrowup', 'arrowdown', 'arrowleft', 'arrowright', 'w', 's', '+', '=', '-'].includes(k)) {
    if (k.startsWith('arrow')) e.preventDefault();
    keys.add(k);
    flying = null;
    firstInteraction();
  }
});
window.addEventListener('keyup', (e) => keys.delete(e.key.toLowerCase()));
window.addEventListener('blur', () => keys.clear());

function applyKeys() {
  const a = 0.012;
  if (keys.has('arrowleft')) vel.x -= a;
  if (keys.has('arrowright')) vel.x += a;
  if (keys.has('arrowup')) vel.y += a;
  if (keys.has('arrowdown')) vel.y -= a;
  if (keys.has('w') || keys.has('+') || keys.has('=')) vel.z -= a * 1.6;
  if (keys.has('s') || keys.has('-')) vel.z += a * 1.6;
}

// ---------- Picking: hover and open ----------
const raycaster = new THREE.Raycaster();
const ndc = new THREE.Vector2();
let hovered = null;

function pick(x, y) {
  ndc.set((x / window.innerWidth) * 2 - 1, -(y / window.innerHeight) * 2 + 1);
  raycaster.setFromCamera(ndc, camera);
  const hits = raycaster.intersectObjects(scene.children, true);
  // the nearest card that is actually visible
  const hit = hits.find((h) => h.object.material.uniforms.uOpacity.value > 0.35);
  return hit ? hit.object : null;
}

let hoverQueued = null;
function hoverAt(x, y) {
  hoverQueued = { x, y };
}
function applyHover() {
  if (!hoverQueued) return;
  hovered = pick(hoverQueued.x, hoverQueued.y);
  canvas.classList.toggle('is-over-photo', !!hovered);
  hoverQueued = null;
}

// ---------- Photo viewer ----------
const viewer = document.getElementById('viewer');
const viewerImg = document.getElementById('viewer-img');
const viewerTitle = document.getElementById('viewer-title');
const viewerPlace = document.getElementById('viewer-place');
const viewerLink = document.getElementById('viewer-link');

function openAt(x, y) {
  const card = pick(x, y);
  if (!card) return;
  const p = photos[card.userData.index];
  viewerImg.src = `${p.src}?v=${V}`;
  viewerImg.width = p.w;
  viewerImg.height = p.h;
  viewerImg.alt = p.alt || p.title || `A photo from ${p.place}`;
  viewerTitle.textContent = p.title || p.place;
  viewerPlace.textContent = [p.place, p.country].filter(Boolean).join(' · ');
  viewerLink.href = `https://bdbphotography.site/${p.slug}/`;
  viewerLink.firstChild.textContent = `See ${p.place} on the globe `;
  viewer.showModal();
}
document.getElementById('viewer-close').addEventListener('click', () => viewer.close());
viewer.addEventListener('click', (e) => {
  if (e.target === viewer || e.target.classList.contains('viewer-figure')) viewer.close();
});

// ---------- Tools ----------
const btnFull = document.getElementById('btn-fullscreen');
if (document.fullscreenEnabled) {
  btnFull.hidden = false;
  btnFull.addEventListener('click', () => {
    if (document.fullscreenElement) document.exitFullscreen();
    else document.documentElement.requestFullscreen();
  });
  document.addEventListener('fullscreenchange', () => {
    const on = !!document.fullscreenElement;
    btnFull.classList.toggle('is-on', on);
    btnFull.setAttribute('aria-label', on ? 'Leave full screen' : 'Enter full screen');
  });
}
document.getElementById('btn-reset').addEventListener('click', () => flyTo(START));

// ---------- Frame loop ----------
const clock = new THREE.Clock();
const tmp = new THREE.Vector3();

function tick() {
  const dt = Math.min(clock.getDelta(), 0.05);
  const f = dt * 60; // 1 at 60 fps

  if (flying) {
    flying.t += dt / flying.dur;
    const t = Math.min(1, flying.t);
    camera.position.lerpVectors(flying.from, flying.to, easeInOut(t));
    if (t >= 1) flying = null;
  } else {
    applyKeys();
    if (pointers.size === 0) {
      camera.position.x += vel.x * f;
      camera.position.y += vel.y * f;
    }
    camera.position.z += vel.z * f;
    const damp = Math.pow(DAMP, f);
    if (pointers.size === 0) {
      vel.x *= damp;
      vel.y *= damp;
    }
    vel.z *= damp;
  }

  updateChunks();
  if (!pointers.size) applyHover();

  // fade cards by depth: darker and fainter in the distance, gone as they pass you
  for (const group of chunks.values()) {
    for (const card of group.children) {
      const u = card.material.uniforms;
      const data = card.userData;
      if (data.entry.ready && u.uMap.value !== data.entry.tex) u.uMap.value = data.entry.tex;
      if (data.entry.ready) u.uLoaded.value = Math.min(1, u.uLoaded.value + dt * 3);

      tmp.copy(card.position).sub(camera.position);
      const depth = -tmp.z;
      const near = THREE.MathUtils.smoothstep(depth, NEAR_FADE[0], NEAR_FADE[1]);
      const far = 1 - THREE.MathUtils.smoothstep(depth, FAR * 0.42, FAR);
      const target = near * Math.pow(far, 1.4);
      u.uOpacity.value += (target - u.uOpacity.value) * Math.min(1, dt * 10);

      const h = card === hovered && !pointers.size ? 1 : 0;
      data.hover += (h - data.hover) * Math.min(1, dt * 12);
      const s = 1 + data.hover * 0.03;
      card.scale.set(data.base.x * s, data.base.y * s, 1);
    }
  }

  renderer.render(scene, camera);
}

// intro: drift in from behind the first photos
if (!reduceMotion) camera.position.set(START.x, START.y, START.z + 7);
updateChunks();
flyTo(START, 2.2);
renderer.setAnimationLoop(tick);

// the viewer pauses nothing, but hide the hint for good once a photo is opened
viewer.addEventListener('close', firstInteraction);
