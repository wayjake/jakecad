/*
 * The 3D scene: the solids from app/cad/model.ts, drawn with React Three Fiber. ModelView loads this file
 * on demand, so the sheet doesn't pay for three.js. It renders only when something changed.
 */
import { Canvas, extend, useFrame, useThree, type ThreeEvent } from "@react-three/fiber";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import type { Model, Solid } from "~/cad/model";
import type { SliceView, Units } from "~/cad/types";
import { VIEWS } from "~/cad/views";
import { Dims, sizedBox, sizedSolid } from "./ModelDims";
import { toScene, unit } from "./scene-axes";

export type Camera = SliceView | "iso";
/** Which way to look. A new object looks again, even from the same side. */
export type Look = { from: Camera };

const Controls = extend(OrbitControls);
const FOV = 28;

function solidGeometry(s: Solid) {
  const shape = new THREE.Shape();
  if (s.round) shape.absarc(s.round.x, s.round.y, s.round.r, 0, Math.PI * 2);
  else shape.setFromPoints(s.outline.map((p) => new THREE.Vector2(p.x, p.y)));
  for (const h of s.holes) shape.holes.push(new THREE.Path().absarc(h.x, h.y, h.r, 0, Math.PI * 2, true));
  const g = new THREE.ExtrudeGeometry(shape, { depth: s.n1 - s.n0, bevelEnabled: false, curveSegments: 32 });
  g.translate(0, 0, s.n0);
  const def = VIEWS[s.view];
  g.applyMatrix4(new THREE.Matrix4().makeBasis(unit(def.u), unit(def.v), unit(def.n)));
  return g;
}
/** The whole piece's bounds, in scene axes. */
function boundsOf(solids: Solid[]) {
  const box = new THREE.Box3();
  for (const s of solids) {
    const at = new THREE.Vector3(...s.at);
    box.expandByPoint(toScene(at)).expandByPoint(toScene(at.clone().add(new THREE.Vector3(...s.size))));
  }
  return box;
}

/* ================= colors ================= */
const TOKENS = ["wood", "ink", "accent", "grid", "muted", "dim"] as const;
type Colors = Record<(typeof TOKENS)[number], string>;
const DARK = "(prefers-color-scheme: dark)";
const onTheme = (fn: () => void) => {
  const m = window.matchMedia(DARK);
  m.addEventListener("change", fn);
  return () => m.removeEventListener("change", fn);
};
/** The chrome's color tokens; they change with the system's light or dark setting. */
function useColors(): Colors {
  const dark = useSyncExternalStore(onTheme, () => window.matchMedia(DARK).matches);
  return useMemo(() => {
    const cs = getComputedStyle(document.documentElement);
    return Object.fromEntries(TOKENS.map((t) => [t, cs.getPropertyValue("--color-" + t).trim() || "#888888"])) as Colors;
  }, [dark]);
}
const mix = (a: string, b: string, t: number) => new THREE.Color(a).lerp(new THREE.Color(b), t);

/* ================= the scene ================= */
type PickFn = (ids: string[], add: boolean) => void;

type Props = { model: Model; selection: string[]; look: Look; /** Show dimensions, in these units. */ dims: Units | null; onPick: PickFn };

export default function ModelCanvas({ model, selection, look, dims, onPick }: Props) {
  const colors = useColors();
  const box = useMemo(() => boundsOf(model.solids), [model]);
  const [hover, setHover] = useState<string | null>(null);
  const hovered = model.solids.find((s) => s.key === hover);

  // Legs share shapes: one drawn leg stands for two. A solid whose every shape is selected was picked itself;
  // otherwise light up everything the selected shape stands for.
  const lit = useMemo(() => {
    const sel = new Set(selection),
      whole = model.solids.filter((s) => s.ids.every((id) => sel.has(id))),
      covered = new Set(whole.flatMap((s) => s.ids));
    return new Set(model.solids.filter((s) => whole.includes(s) || s.ids.some((id) => sel.has(id) && !covered.has(id))));
  }, [model, selection]);

  // the picked part's own size; for a mixed pick, the size around all of it; with nothing picked, the whole piece
  const measured = useMemo(() => {
    if (!dims || !model.solids.length) return null;
    const [first, ...rest] = lit;
    if (!first) return sizedBox(box, dims);
    const one = sizedSolid(first, dims),
      read = (m: typeof one) => m.sides.map((s) => s.label).join();
    return rest.every((s) => read(sizedSolid(s, dims)) === read(one)) ? one : sizedBox(boundsOf([...lit]), dims);
  }, [model, box, lit, dims]);
  const size = box.getSize(new THREE.Vector3()),
    span = Math.max(size.x, size.y, size.z);

  return (
    <div className="absolute inset-0" title={hovered && (hovered.name || "Unnamed part")} style={{ cursor: hovered ? "pointer" : "grab" }}>
      <Canvas flat frameloop="demand" dpr={[1, 2]} camera={{ fov: FOV }} onPointerMissed={(e) => onPick([], e.shiftKey)}>
        <hemisphereLight args={["#ffffff", "#8a8a80", 1.5]} />
        <Headlight />
        <Rig box={box} look={look} />
        <group rotation-x={-Math.PI / 2}>
          {model.solids.map((s) => (
            <Part key={s.key} solid={s} colors={colors} on={lit.has(s)} hot={s === hovered} onPick={onPick} onHover={setHover} />
          ))}
        </group>
        {measured && <Dims of={measured} gap={span * (lit.size ? 0.05 : 0.08)} short={span * 0.13} color={colors.dim} />}
        {!box.isEmpty() && <Ground box={box} colors={colors} />}
      </Canvas>
    </div>
  );
}

function Part({ solid, colors, on, hot, onPick, onHover }: { solid: Solid; colors: Colors; on: boolean; hot: boolean; onPick: PickFn; onHover: (set: (now: string | null) => string | null) => void }) {
  const geo = useMemo(() => solidGeometry(solid), [solid]);
  const edges = useMemo(() => new THREE.EdgesGeometry(geo, 25), [geo]);
  // fiber disposes what it creates from JSX; these two are ours
  useEffect(() => () => geo.dispose(), [geo]);
  useEffect(() => () => edges.dispose(), [edges]);

  const { key, guessed } = solid;
  const leave = () => onHover((now) => (now === key ? null : now));
  useEffect(() => leave, [key]);

  return (
    <mesh
      geometry={geo}
      // stopPropagation: only the nearest part under the pointer counts
      onClick={(e: ThreeEvent<MouseEvent>) => {
        e.stopPropagation();
        if (e.delta <= 4) onPick(solid.ids, e.shiftKey); // further than that was an orbit
      }}
      onPointerOver={(e) => {
        e.stopPropagation();
        if (!e.buttons) onHover(() => key);
      }}
      onPointerOut={leave}
    >
      <meshStandardMaterial
        key={guessed ? "guessed" : "known"}
        color={mix(colors.wood, colors.accent, on ? 0.6 : hot ? 0.25 : 0)}
        roughness={0.85}
        transparent={guessed}
        opacity={guessed ? 0.5 : 1}
        depthWrite={!guessed}
        polygonOffset
        polygonOffsetFactor={1}
        polygonOffsetUnits={1}
      />
      <lineSegments geometry={edges} raycast={() => null}>
        <lineBasicMaterial color={on ? colors.accent : colors.ink} transparent opacity={guessed ? 0.45 : 0.85} />
      </lineSegments>
    </mesh>
  );
}

/** A light that follows the viewer, so every side is readable. */
function Headlight() {
  const light = useRef<THREE.DirectionalLight>(null);
  useFrame(({ camera }) => light.current?.position.set(-0.5, 1.2, 0.9).applyMatrix4(camera.matrixWorld));
  return <directionalLight ref={light} intensity={2.1} />;
}

/** The camera: orbits by hand, looks from a side when asked, and keeps the piece in frame as the panel resizes. */
function Rig({ box, look }: { box: THREE.Box3; look: Look }) {
  const camera = useThree((s) => s.camera) as THREE.PerspectiveCamera;
  const gl = useThree((s) => s.gl);
  const aspect = useThree((s) => s.size.width / Math.max(1, s.size.height));
  const invalidate = useThree((s) => s.invalidate);
  const controls = useRef<OrbitControls>(null);
  const fit = useRef<{ look: Look; sin: number } | null>(null); // what the camera was last set up for

  useLayoutEffect(() => {
    const c = controls.current;
    if (!c) return;
    if (box.isEmpty()) {
      fit.current = null;
      return;
    }
    // half the view angle across the panel's narrower direction
    const half = (FOV * Math.PI) / 360,
      sin = Math.sin(Math.min(half, Math.atan(Math.tan(half) * aspect)));
    const was = fit.current;
    if (!was || was.look !== look) {
      const ball = box.getBoundingSphere(new THREE.Sphere()),
        from = look.from;
      const dir = from === "iso" ? new THREE.Vector3(0.75, 0.55, 1) : toScene(unit(VIEWS[from].n));
      // straight up or down has no "up"; lean a hair so the paper's up stays up
      if (from === "top" || from === "bottom") dir.addScaledVector(toScene(unit(VIEWS[from].v)), -0.001);
      const far = (ball.radius / sin) * 1.05;
      c.target.copy(ball.center);
      camera.position.copy(ball.center).addScaledVector(dir.normalize(), far);
      camera.near = far / 100;
      camera.far = far * 20;
      camera.updateProjectionMatrix();
    } else if (was.sin !== sin) {
      // step back in a narrower panel, closer in a wider one
      camera.position.sub(c.target).multiplyScalar(was.sin / sin).add(c.target);
    } else return; // an edit: leave the camera where the user put it
    fit.current = { look, sin };
    c.update();
    invalidate();
  }, [box, look, aspect, camera, invalidate]);

  useEffect(() => {
    const c = controls.current,
      draw = () => invalidate();
    c?.addEventListener("change", draw);
    return () => c?.removeEventListener("change", draw);
  }, [camera, gl, invalidate]);

  return <Controls ref={controls} args={[camera, gl.domElement]} />;
}

/** A floor grid, with the compass points written at its edges. */
function Ground({ box, colors }: { box: THREE.Box3; colors: Colors }) {
  const size = box.getSize(new THREE.Vector3()),
    mid = box.getCenter(new THREE.Vector3()),
    span = Math.max(size.x, size.z, 6),
    cell = [0.5, 1, 2, 6, 12, 24, 48, 96].find((c) => span / c <= 14) ?? 192,
    n = Math.ceil((span * 1.5) / cell / 2) * 2;
  return (
    <group position={[mid.x, box.min.y - 0.02, mid.z]}>
      <gridHelper args={[n * cell, n, colors.grid, colors.grid]} material-transparent material-opacity={0.28} material-depthWrite={false} />
      {(["north", "east", "south", "west"] as const).map((v) => (
        <Letter key={v} text={VIEWS[v].short} color={colors.muted} size={span * 0.09} position={toScene(unit(VIEWS[v].n)).multiplyScalar((n * cell) / 2 + span * 0.06)} />
      ))}
    </group>
  );
}

function Letter({ text, color, size, position }: { text: string; color: string; size: number; position: THREE.Vector3 }) {
  const map = useMemo(() => {
    const c = document.createElement("canvas");
    c.width = c.height = 64;
    const g = c.getContext("2d")!;
    g.font = "600 46px " + getComputedStyle(document.documentElement).getPropertyValue("--font-display");
    g.textAlign = "center";
    g.textBaseline = "middle";
    g.fillStyle = color;
    g.fillText(text, 32, 34);
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }, [text, color]);
  useEffect(() => () => map.dispose(), [map]);
  return (
    <sprite position={position} scale={size}>
      <spriteMaterial map={map} transparent depthWrite={false} />
    </sprite>
  );
}
