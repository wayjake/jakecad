/*
 * Dimension lines in the 3D scene: length, width and height of one box, along its own edges, so an angled
 * brace reads its real length. They sit on whichever edges face away from the piece as the camera moves.
 */
import { Html, Line } from "@react-three/drei";
import { useFrame } from "@react-three/fiber";
import { useState } from "react";
import * as THREE from "three";
import type { Solid } from "~/cad/model";
import type { Units } from "~/cad/types";
import { fmtLen } from "~/cad/units";
import { VIEWS } from "~/cad/views";
import { toScene, unit } from "./scene-axes";

type Side = { dir: THREE.Vector3; half: number; label: string | null };
/** A box at any angle: its center and three perpendicular sides, in scene axes. */
export type Sized = { center: THREE.Vector3; sides: [Side, Side, Side] };

export function sizedBox(box: THREE.Box3, units: Units): Sized {
  const size = box.getSize(new THREE.Vector3());
  const side = (x: number, y: number, z: number, len: number): Side => ({ dir: new THREE.Vector3(x, y, z), half: len / 2, label: fmtLen(len, units) });
  return { center: box.getCenter(new THREE.Vector3()), sides: [side(1, 0, 0, size.x), side(0, 1, 0, size.y), side(0, 0, 1, size.z)] };
}

/** A solid measured along its own edges rather than the world's; `dx` is where its piece stands. */
export function sizedSolid(s: Solid, units: Units, dx = 0): Sized {
  const def = VIEWS[s.view],
    u = toScene(unit(def.u)),
    v = toScene(unit(def.v)),
    n = toScene(unit(def.n));
  const place = (x: number, y: number) => u.clone().multiplyScalar(x).addScaledVector(v, y).addScaledVector(n, (s.n0 + s.n1) / 2).add(new THREE.Vector3(dx, 0, 0));
  const depth: Side = { dir: n, half: (s.n1 - s.n0) / 2, label: fmtLen(s.n1 - s.n0, units) };
  if (s.round) {
    const { x, y, r } = s.round;
    return { center: place(x, y), sides: [{ dir: u, half: r, label: "⌀ " + fmtLen(r * 2, units) }, { dir: v, half: r, label: null }, depth] };
  }
  if (s.poly) {
    // a notched outline is measured by the board it is cut from
    const range = (k: "x" | "y") => [Math.min(...s.outline.map((p) => p[k])), Math.max(...s.outline.map((p) => p[k]))];
    const [x0, x1] = range("x"),
      [y0, y1] = range("y");
    return { center: place((x0 + x1) / 2, (y0 + y1) / 2), sides: [{ dir: u, half: (x1 - x0) / 2, label: fmtLen(x1 - x0, units) }, { dir: v, half: (y1 - y0) / 2, label: fmtLen(y1 - y0, units) }, depth] };
  }
  const [a, b, c, d] = s.outline;
  const edge = (p: typeof a, q: typeof a): Side => {
    const len = Math.hypot(q.x - p.x, q.y - p.y);
    return { dir: u.clone().multiplyScalar((q.x - p.x) / len).addScaledVector(v, (q.y - p.y) / len), half: len / 2, label: fmtLen(len, units) };
  };
  return { center: place((a.x + c.x) / 2, (a.y + c.y) / 2), sides: [edge(a, b), edge(a, d), depth] };
}

/** Which edge a side is measured on (the signs of the two other sides), and which of those it is pushed out along. */
type Spot = { side: number; signs: [number, number, number]; out: number };

function spotsFor({ center, sides }: Sized, camera: THREE.Camera): Spot[] {
  const view = camera.position.clone().sub(center).normalize(),
    right = new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 0),
    up = new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 1);
  const facing = sides.map((s) => s.dir.dot(view));
  const spots: Spot[] = [];
  sides.forEach((s, a) => {
    if (s.label === null || Math.abs(facing[a]) > 0.97) return; // seen end-on there is nothing to measure
    const b = (a + 1) % 3,
      c = (a + 2) % 3;
    const level = Math.abs(s.dir.dot(right)) >= Math.abs(s.dir.dot(up));
    let best: [number, number, number] | null = null,
      score = Infinity;
    for (const sb of [-1, 1])
      for (const sc of [-1, 1]) {
        // on the outline of the box exactly one of the two faces meeting at the edge can be seen
        if (facing[b] * sb > 1e-3 === facing[c] * sc > 1e-3) continue;
        const mid = sides[b].dir.clone().multiplyScalar(sb * sides[b].half).addScaledVector(sides[c].dir, sc * sides[c].half);
        const at = level ? mid.dot(up) : mid.dot(right); // the lowest level edge, the leftmost upright one
        if (at < score - 1e-6) {
          score = at;
          best = [0, 0, 0];
          best[b] = sb;
          best[c] = sc;
        }
      }
    if (!best) return;
    // push out along the floor where that reads, otherwise whichever way runs across the view
    const cost = (i: number) => (Math.abs(facing[i]) > 0.85 ? 10 : 0) + Math.abs(sides[i].dir.y) + Math.abs(facing[i]) * 0.1;
    spots.push({ side: a, signs: best, out: cost(b) <= cost(c) ? b : c });
  });
  return spots;
}

/** `gap` is how far the lines stand off the box; `short` is the length below which a label no longer fits on its line. */
export function Dims({ of, gap, short, color }: { of: Sized; gap: number; short: number; color: string }) {
  const [spots, setSpots] = useState<Spot[]>([]);
  useFrame(({ camera }) => {
    const next = spotsFor(of, camera);
    if (JSON.stringify(next) !== JSON.stringify(spots)) setSpots(next);
  });
  return spots.map(({ side, signs, out }) => {
    const s = of.sides[side];
    const corner = of.center.clone();
    signs.forEach((sign, i) => corner.addScaledVector(of.sides[i].dir, sign * of.sides[i].half));
    const away = of.sides[out].dir.clone().multiplyScalar(signs[out] * gap);
    const at = (along: number, off: number) => corner.clone().addScaledVector(s.dir, along * s.half).addScaledVector(away, off);
    const a = at(-1, 1),
      b = at(1, 1);
    const line = { color, depthTest: false, transparent: true, renderOrder: 10, raycast: () => null };
    // ends: an extension line from the part, and a short tick across the dimension line
    const tick = (p: THREE.Vector3) => {
      const t = s.dir.clone().add(away.clone().normalize()).multiplyScalar(gap * 0.14);
      return [p.clone().sub(t), p.clone().add(t)];
    };
    return (
      <group key={side}>
        <Line {...line} points={[a, b]} lineWidth={1.5} />
        <Line {...line} segments points={[at(-1, 0.15), at(-1, 1.2), at(1, 0.15), at(1, 1.2)]} lineWidth={1} opacity={0.6} />
        <Line {...line} segments points={[...tick(a), ...tick(b)]} lineWidth={2} />
        {/* on a side too short to hold its label, the label sits beyond the line */}
        <Html center position={at(0, s.half * 2 < short ? 1.7 : 1)} zIndexRange={[5, 0]} style={{ pointerEvents: "none" }}>
          <span className="block select-none whitespace-nowrap rounded-[3px] bg-paper px-1 font-display text-[14px] font-semibold leading-[1.25] tabular-nums text-dim">{s.label}</span>
        </Html>
      </group>
    );
  });
}
