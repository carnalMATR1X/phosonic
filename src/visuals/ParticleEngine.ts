import * as THREE from "three/webgpu";
import {
  Fn,
  cos,
  float,
  hash,
  instancedArray,
  instanceIndex,
  mix,
  sin,
  smoothstep,
  uniform,
  uv,
  vec3,
} from "three/tsl";
import type { PhosonicState } from "../core/state";

const PARTICLE_COUNT = 25_000;

export class ParticleEngine {
  private renderer: THREE.WebGPURenderer;
  private scene: THREE.Scene;
  private camera: THREE.PerspectiveCamera;
  private computeUpdate!: THREE.ComputeNode;

  // Uniforms bridged from the State Bus every frame
  private uTime = uniform(0.0);
  private uDt = uniform(1 / 60);
  private uDamping = uniform(0.88);

  private uRightPos = uniform(new THREE.Vector3(0, 0, 0));
  private uRightActive = uniform(0.0);
  private uRightFist = uniform(0.0); // 0 = open palm (repel), 1 = clenched fist (gravity vortex)

  private uLeftPos = uniform(new THREE.Vector3(0, 0, 0));
  private uLeftActive = uniform(0.0);
  private uLeftFist = uniform(0.0);

  private uAudioEnergy = uniform(0.0);
  private uBass = uniform(0.0);
  private uHigh = uniform(0.0);

  constructor(private container: HTMLElement) {
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x000000);

    this.camera = new THREE.PerspectiveCamera(
      60,
      window.innerWidth / window.innerHeight,
      0.1,
      100,
    );
    this.camera.position.z = 8.5;

    this.renderer = new THREE.WebGPURenderer({ antialias: false });
    this.renderer.setPixelRatio(1);
    this.renderer.setSize(window.innerWidth, window.innerHeight);
    this.container.appendChild(this.renderer.domElement);
  }

  async init(): Promise<void> {
    await this.renderer.init();

    const positions = instancedArray(PARTICLE_COUNT, "vec3");
    const homePositions = instancedArray(PARTICLE_COUNT, "vec3");
    const velocities = instancedArray(PARTICLE_COUNT, "vec3");

    // 1. Sculpt a resilient 3D organic ellipsoid as the home formation
    const computeInit = Fn(() => {
      const idx = instanceIndex;
      const u = hash(idx.add(1));
      const v = hash(idx.add(2));
      const w = hash(idx.add(3));

      const theta = u.mul(6.283185);
      const phi = v.mul(3.141592);
      const radius = float(1.8).add(w.mul(3.4));

      const x = radius.mul(sin(phi)).mul(cos(theta)).mul(1.45);
      const y = radius.mul(cos(phi)).mul(0.95);
      const z = radius.mul(sin(phi)).mul(sin(theta)).mul(0.85);

      const startPos = vec3(x, y, z);
      homePositions.element(idx).assign(startPos);
      positions.element(idx).assign(startPos);
      velocities.element(idx).assign(vec3(0.0, 0.0, 0.0));
    })().compute(PARTICLE_COUNT);

    await this.renderer.computeAsync(computeInit);

    // 2. Per-frame spring + dual-hand interaction + fist gravity well
    this.computeUpdate = Fn(() => {
      const idx = instanceIndex;
      const pos = positions.element(idx);
      const home = homePositions.element(idx);
      const vel = velocities.element(idx);

      // Gentle ambient breathing wave
      const waveX = sin(home.y.mul(0.8).add(this.uTime.mul(0.7))).mul(0.22);
      const waveY = cos(home.x.mul(0.7).add(this.uTime.mul(0.6))).mul(0.22);
      const waveZ = sin(
        home.x.add(home.y).mul(0.5).add(this.uTime.mul(0.5)),
      ).mul(0.18);

      // Beat-reactive breathing expansion
      const bassScale = float(1.0).add(this.uBass.mul(0.3));
      const targetHome = home.mul(bassScale).add(vec3(waveX, waveY, waveZ));

      // Restoring spring relaxes slightly during a fist breakdown so particles can get pulled in
      const springStrength = mix(float(3.8), float(1.4), this.uRightFist);
      const springForce = targetHome.sub(pos).mul(springStrength);

      // --- Right Hand: Open Palm = Local Repel & Ripple | Fist = Gravity Vortex ---
      const fromRight = pos.sub(this.uRightPos);
      const distRight = fromRight.length();
      const rightRadius = mix(float(3.2), float(6.5), this.uRightFist);
      const rightInf = smoothstep(rightRadius, 0.0, distRight).mul(
        this.uRightActive,
      );
      const rightDir = fromRight.div(distRight.add(0.001));

      // +14 pushes outward on open palm; -18 pulls inward on clenched fist
      const rightRadialStrength = mix(
        float(14.0),
        float(-18.0),
        this.uRightFist,
      );
      const rightRadial = rightDir.mul(rightInf.mul(rightRadialStrength));
      const rightSwirl = vec3(rightDir.y.negate(), rightDir.x, float(0.0)).mul(
        rightInf.mul(
          float(4.5)
            .add(this.uAudioEnergy.mul(8.5))
            .add(this.uRightFist.mul(10.0)),
        ),
      );

      // --- Left Hand: Local Ripple & Counter-Swirl (amplified on left fist echo) ---
      const fromLeft = pos.sub(this.uLeftPos);
      const distLeft = fromLeft.length();
      const leftInf = smoothstep(3.2, 0.0, distLeft).mul(this.uLeftActive);
      const leftDir = fromLeft.div(distLeft.add(0.001));

      const leftRepel = leftDir.mul(leftInf.mul(12.0));
      const leftSwirl = vec3(leftDir.y, leftDir.x.negate(), float(0.0)).mul(
        leftInf.mul(float(4.5).add(this.uLeftFist.mul(11.0))),
      );

      const totalForce = springForce
        .add(rightRadial)
        .add(rightSwirl)
        .add(leftRepel)
        .add(leftSwirl);

      vel.addAssign(totalForce.mul(this.uDt));
      vel.mulAssign(this.uDamping);
      pos.addAssign(vel.mul(this.uDt));
    })().compute(PARTICLE_COUNT);

    // 3. Crisp pinpoint sprites with energy + velocity colour shifts
    const material = new THREE.SpriteNodeMaterial({
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });

    material.positionNode = positions.toAttribute();
    material.scaleNode = float(0.018).add(this.uBass.mul(0.022));

    const speedGlow = velocities
      .toAttribute()
      .length()
      .mul(0.18)
      .clamp(0.0, 1.0);
    material.colorNode = vec3(
      float(0.22).add(this.uBass.mul(0.65)).add(speedGlow.mul(0.42)),
      float(0.62).add(this.uHigh.mul(0.35)).sub(this.uBass.mul(0.15)),
      float(1.0).sub(speedGlow.mul(0.35)),
    );

    const distFromCentre = uv().sub(0.5).length();
    material.opacityNode = smoothstep(0.45, 0.28, distFromCentre).mul(0.75);

    const sprites = new THREE.Sprite(material);
    sprites.count = PARTICLE_COUNT;
    this.scene.add(sprites);

    window.addEventListener("resize", this.onResize);
  }

  update(state: PhosonicState, dt: number): void {
    const safeDt = Math.min(dt, 0.033);
    this.uDt.value = safeDt;
    this.uDamping.value = Math.pow(0.88, safeDt * 60);
    this.uTime.value += safeDt;

    // Right hand uniforms
    this.uRightActive.value = state.rightHand.active ? 1.0 : 0.0;
    this.uRightPos.value.set(
      state.rightHand.x * 6.0,
      state.rightHand.y * 3.5,
      state.rightHand.z * 2.0,
    );
    const targetRightFist =
      state.rightHand.active && state.rightHand.openness < 0.35 ? 1.0 : 0.0;
    this.uRightFist.value +=
      (targetRightFist - this.uRightFist.value) * (1 - Math.exp(-10 * safeDt));

    // Left hand uniforms
    this.uLeftActive.value = state.leftHand.active ? 1.0 : 0.0;
    this.uLeftPos.value.set(
      state.leftHand.x * 6.0,
      state.leftHand.y * 3.5,
      state.leftHand.z * 2.0,
    );
    const targetLeftFist =
      state.leftHand.active && state.leftHand.openness < 0.35 ? 1.0 : 0.0;
    this.uLeftFist.value +=
      (targetLeftFist - this.uLeftFist.value) * (1 - Math.exp(-10 * safeDt));

    // Subtle camera depth response to standing distance
    const targetCamZ = state.body.active
      ? 9.5 - state.body.distance * 2.2
      : 8.5;
    this.camera.position.z +=
      (targetCamZ - this.camera.position.z) * (1 - Math.exp(-4 * safeDt));

    this.uAudioEnergy.value = state.audio.energy;
    this.uBass.value = state.audio.low;
    this.uHigh.value = state.audio.high;

    this.renderer.compute(this.computeUpdate);
    this.renderer.render(this.scene, this.camera);
  }

  private onResize = (): void => {
    this.camera.aspect = window.innerWidth / window.innerHeight;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(window.innerWidth, window.innerHeight);
  };

  dispose(): void {
    window.removeEventListener("resize", this.onResize);
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }
}
