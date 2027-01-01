import * as THREE from "three";
import type { Dir } from "~/cad/views";

export const unit = (d: Dir) => new THREE.Vector3().setComponent(d.axis, d.sign);
/** The drawing is Z-up, three.js is Y-up. */
export const toScene = (v: THREE.Vector3) => new THREE.Vector3(v.x, v.z, -v.y);
