import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import { MeshoptDecoder } from "three/addons/libs/meshopt_decoder.module.js";
import { DRACOLoader } from "three/addons/loaders/DRACOLoader.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { MTLLoader } from "three/addons/loaders/MTLLoader.js";
import { OBJLoader } from "three/addons/loaders/OBJLoader.js";
import { STLLoader } from "three/addons/loaders/STLLoader.js";

const PLAIN = 0xb8bcc4;
const HOME = new THREE.Vector3(0.52, 0.3, 0.85).normalize();
const LENS = 28;
const NEAREST = 0.12;
const FARTHEST = 4;
const TURNS_FOR = 420;
const SETTLES_FOR = 500;

const calm = matchMedia("(prefers-reduced-motion: reduce)");
const manager = new THREE.LoadingManager();

const plain = (props) =>
  new THREE.MeshStandardMaterial({
    color: PLAIN,
    roughness: 0.6,
    side: THREE.DoubleSide,
    ...props,
  });

/** The room lights only standard materials, and an OBJ comes with an older kind. */
const lit = (old) =>
  old.isMeshPhongMaterial
    ? plain({
        name: old.name,
        color: old.color,
        map: old.map,
        normalMap: old.normalMap,
        bumpMap: old.bumpMap,
        bumpScale: old.bumpScale,
        alphaMap: old.alphaMap,
        emissive: old.emissive,
        emissiveMap: old.emissiveMap,
        opacity: old.opacity,
        transparent: old.transparent,
        vertexColors: old.vertexColors,
        flatShading: old.flatShading,
        roughness: 1 - Math.sqrt(Math.min(old.shininess, 1000) / 1000),
      })
    : old;

async function readGltf(bytes) {
  const draco = new DRACOLoader(manager).setDecoderPath("/draco/");
  const loader = new GLTFLoader(manager).setDRACOLoader(draco).setMeshoptDecoder(MeshoptDecoder);
  const { scene, animations } = await loader.parseAsync(bytes, "");
  draco.dispose();
  return { scene, animations };
}

function readStl(bytes) {
  const geometry = new STLLoader().parse(bytes);
  // An STL stands on its XY plane.
  geometry.rotateX(-Math.PI / 2);
  geometry.computeVertexNormals();
  const colors = geometry.hasColors ? { color: 0xffffff, vertexColors: true } : {};
  return { scene: new THREE.Mesh(geometry, plain(colors)) };
}

async function readObj(bytes) {
  const text = new TextDecoder().decode(bytes);
  const loader = new OBJLoader(manager);
  const [, written] = text.match(/^mtllib\s+(data:\S+)/m) ?? [];
  if (written) {
    const described = await (await fetch(written)).text();
    loader.setMaterials(new MTLLoader(manager).parse(described, ""));
  }
  const scene = loader.parse(text);
  scene.traverse((part) => {
    if (!part.isMesh) return;
    const materials = [part.material]
      .flat()
      .map((material) => (written || material.vertexColors ? lit(material) : plain()));
    part.material = Array.isArray(part.material) ? materials : materials[0];
  });
  return { scene };
}

const readers = { glb: readGltf, gltf: readGltf, stl: readStl, obj: readObj };

/** A soft shadow under the model, as wide as what it stands on. */
function shadowOf(size) {
  const paper = document.createElement("canvas");
  paper.width = paper.height = 256;
  const pen = paper.getContext("2d");
  const fade = pen.createRadialGradient(128, 128, 10, 128, 128, 126);
  fade.addColorStop(0, "rgba(0,0,0,.42)");
  fade.addColorStop(0.6, "rgba(0,0,0,.1)");
  fade.addColorStop(1, "rgba(0,0,0,0)");
  pen.fillStyle = fade;
  pen.fillRect(0, 0, 256, 256);
  const spread = 0.4 * Math.min(size.y, Math.max(size.x, size.z));
  const shadow = new THREE.Mesh(
    new THREE.PlaneGeometry(size.x + spread, size.z + spread),
    new THREE.MeshBasicMaterial({
      map: new THREE.CanvasTexture(paper),
      transparent: true,
      depthWrite: false,
      toneMapped: false,
    }),
  );
  shadow.rotation.x = -Math.PI / 2;
  shadow.position.y = -size.y / 2 - size.length() * 0.002;
  return shadow;
}

const keeps = (view) => dispatchEvent(new CustomEvent("unblock-view", { detail: view }));

async function show() {
  const answer = await fetch("/model");
  if (!answer.ok) throw new Error("The model is gone");
  const { scene: model, animations = [] } = await readers[document.body.dataset.format](
    await answer.arrayBuffer(),
  );
  const box = new THREE.Box3().setFromObject(model);
  if (box.isEmpty()) throw new Error("The model has nothing to show");
  const size = box.getSize(new THREE.Vector3());
  const radius = Math.max(size.length() / 2, Number.MIN_VALUE);

  const canvas = document.body.appendChild(document.createElement("canvas"));
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;

  const scene = new THREE.Scene();
  const light = new THREE.PMREMGenerator(renderer);
  scene.environment = light.fromScene(new RoomEnvironment(), 0.03).texture;
  scene.environmentIntensity = 0.75;
  light.dispose();
  const sun = new THREE.DirectionalLight(0xffffff, 1.7);
  sun.position.set(-3, 5, 5);
  model.position.sub(box.getCenter(new THREE.Vector3()));
  scene.add(sun, model, shadowOf(size));

  const camera = new THREE.PerspectiveCamera(LENS, 1, radius / 100, radius * 100);
  const controls = new OrbitControls(camera, canvas);
  controls.enableDamping = true;
  controls.dampingFactor = 0.12;
  controls.enableZoom = false;
  controls.mouseButtons.MIDDLE = THREE.MOUSE.PAN;

  let away = radius;
  let frame = 0;
  let until = 0;
  let turn = null;
  let settling = false;
  const clock = new THREE.Timer();
  const mixer = animations.length && !calm.matches ? new THREE.AnimationMixer(model) : null;
  mixer?.clipAction(animations[0]).play();

  const offset = () => camera.position.clone().sub(controls.target);
  const stand = (from, target) => {
    controls.target.copy(target);
    camera.position.copy(target).add(from);
    controls.update();
  };
  const draw = (now) => {
    frame = 0;
    clock.update(now);
    mixer?.update(clock.getDelta());
    if (turn) {
      const part = Math.min(1, (now - turn.at) / TURNS_FOR);
      const eased = 1 - (1 - part) ** 4;
      const from = turn.from.clone().lerp(HOME, eased).normalize();
      from.multiplyScalar(THREE.MathUtils.lerp(turn.away, away, eased));
      stand(from, turn.target.clone().multiplyScalar(1 - eased));
      if (part === 1) turn = null;
    }
    if (!controls.update() && settling) {
      settling = false;
      keep();
    }
    renderer.render(scene, camera);
    if (mixer || turn || now < until) again();
  };
  const again = () => {
    frame ||= requestAnimationFrame(draw);
  };
  const stir = () => {
    until = performance.now() + SETTLES_FOR;
    again();
  };
  const keep = () => {
    const seen = [offset().divideScalar(away), controls.target.clone().divideScalar(radius)];
    keeps(seen.map((each) => each.toArray()));
  };

  const fit = () => {
    const { clientWidth: width, clientHeight: height } = document.documentElement;
    if (!width || !height) return;
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    const half = THREE.MathUtils.degToRad(LENS / 2);
    const narrowest = Math.min(half, Math.atan(Math.tan(half) * camera.aspect));
    const before = away;
    away = radius / Math.sin(narrowest);
    stand(offset().multiplyScalar(away / before), controls.target.clone());
    renderer.render(scene, camera);
  };

  camera.position.copy(HOME).multiplyScalar(away);
  fit();
  const { view } = document.body.dataset;
  if (view) {
    const [from, target] = JSON.parse(view).map((each) => new THREE.Vector3().fromArray(each));
    stand(from.multiplyScalar(away), target.multiplyScalar(radius));
  }

  controls.addEventListener("start", () => {
    turn = null;
    settling = false;
    stir();
  });
  controls.addEventListener("change", stir);
  controls.addEventListener("end", () => {
    settling = true;
    keep();
    stir();
  });
  canvas.addEventListener("dblclick", () => {
    settling = false;
    keeps(null);
    turn = calm.matches
      ? null
      : { at: performance.now(), from: offset().normalize(), away: offset().length() };
    if (turn) turn.target = controls.target.clone();
    else stand(HOME.clone().multiplyScalar(away), new THREE.Vector3());
    stir();
  });
  canvas.addEventListener("webglcontextrestored", stir);
  new ResizeObserver(fit).observe(document.documentElement);
  manager.onLoad = stir;

  globalThis.unblockZoom = (by) => {
    turn = null;
    const from = offset();
    const reached = THREE.MathUtils.clamp(from.length() * by, away * NEAREST, away * FARTHEST);
    stand(from.setLength(reached), controls.target.clone());
    keep();
    stir();
  };
  stir();
}

globalThis.unblockReady = show().catch((error) => {
  console.error(error);
  document.body.textContent = `Unable to load ${document.title}`;
});
