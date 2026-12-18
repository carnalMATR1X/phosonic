import {
  FilesetResolver,
  HandLandmarker,
  type HandLandmarkerResult,
  type NormalizedLandmark,
} from "@mediapipe/tasks-vision";
import type {
  HandTelemetry,
  PhosonicState,
  TrackingProvider,
} from "../core/state";

// Standard 21-point MediaPipe hand skeleton connections
const HAND_CONNECTIONS: [number, number][] = [
  [0, 1],
  [1, 2],
  [2, 3],
  [3, 4], // Thumb
  [0, 5],
  [5, 6],
  [6, 7],
  [7, 8], // Index
  [5, 9],
  [9, 10],
  [10, 11],
  [11, 12], // Middle
  [9, 13],
  [13, 14],
  [14, 15],
  [15, 16], // Ring
  [13, 17],
  [17, 18],
  [18, 19],
  [19, 20], // Pinky
  [0, 17], // Palm base
];

interface RawHandTarget {
  active: boolean;
  x: number;
  y: number;
  z: number;
  openness: number;
}

export class HandTracker implements TrackingProvider {
  private landmarker: HandLandmarker | null = null;
  private video: HTMLVideoElement;
  private stream: MediaStream | null = null;

  private hudCanvas: HTMLCanvasElement;
  private hudCtx: CanvasRenderingContext2D;

  private lastVideoTime = -1;
  private ready = false;

  // Unsmoothed targets written at webcam FPS (30fps), interpolated at render FPS (60-120fps)
  private leftTarget: RawHandTarget = {
    active: false,
    x: 0,
    y: 0,
    z: 0,
    openness: 1,
  };
  private rightTarget: RawHandTarget = {
    active: false,
    x: 0,
    y: 0,
    z: 0,
    openness: 1,
  };

  constructor() {
    this.video = document.createElement("video");
    this.video.autoplay = true;
    this.video.playsInline = true;
    this.video.muted = true;

    this.hudCanvas = document.createElement("canvas");
    this.hudCanvas.id = "tracking-hud";
    // Internal resolution (2x for crisp HiDPI lines)
    this.hudCanvas.width = 440;
    this.hudCanvas.height = 330;
    document.body.appendChild(this.hudCanvas);

    const ctx = this.hudCanvas.getContext("2d");
    if (!ctx)
      throw new Error("Failed to initialise 2D context for tracking HUD");
    this.hudCtx = ctx;

    this.drawIdleHud("INITIALISING CAMERA...");
  }

  async init(): Promise<void> {
    try {
      // 1. Load local offline MediaPipe WASM + hand model
      const vision = await FilesetResolver.forVisionTasks("/wasm");
      this.landmarker = await HandLandmarker.createFromOptions(vision, {
        baseOptions: {
          modelAssetPath: "/models/hand_landmarker.task",
          delegate: "GPU",
        },
        runningMode: "VIDEO",
        numHands: 2,
        minHandDetectionConfidence: 0.55,
        minHandPresenceConfidence: 0.55,
        minTrackingConfidence: 0.55,
      });

      // 2. Request low-latency webcam stream
      this.stream = await navigator.mediaDevices.getUserMedia({
        video: {
          width: { ideal: 640 },
          height: { ideal: 480 },
          frameRate: { ideal: 30 },
        },
        audio: false,
      });

      this.video.srcObject = this.stream;
      await this.video.play();
      this.ready = true;
      this.drawIdleHud("NO HANDS DETECTED");
    } catch (err) {
      console.warn("[HandTracker] Camera or MediaPipe unavailable:", err);
      this.drawIdleHud("CAMERA UNAVAILABLE");
    }
  }

  update(state: PhosonicState, dt: number): void {
    if (!this.ready || !this.landmarker || this.video.readyState < 2) return;

    // 1. Run inference ONLY when the webcam delivers a new frame
    if (this.video.currentTime !== this.lastVideoTime) {
      this.lastVideoTime = this.video.currentTime;
      const result = this.landmarker.detectForVideo(
        this.video,
        performance.now(),
      );
      this.processResults(result);
      this.drawWireframe(result);
    }

    // 2. Smoothly interpolate telemetry at full display refresh rate
    this.smoothHand(state.leftHand, this.leftTarget, dt);
    this.smoothHand(state.rightHand, this.rightTarget, dt);

    // 3. Compute two-hand spread [0, 1] when both hands are visible
    if (state.leftHand.active && state.rightHand.active) {
      const dx = state.rightHand.x - state.leftHand.x;
      const dy = state.rightHand.y - state.leftHand.y;
      const dist = Math.hypot(dx, dy); // Max ~2.8 across [-1, 1] space
      const targetSpread = Math.min(1, dist / 1.8);
      state.handSpread +=
        (targetSpread - state.handSpread) * (1 - Math.exp(-8 * dt));
    }
  }

  private processResults(result: HandLandmarkerResult): void {
    this.leftTarget.active = false;
    this.rightTarget.active = false;

    const hands = result.landmarks;
    if (!hands || hands.length === 0) return;

    for (let i = 0; i < hands.length; i++) {
      const lm = hands[i];
      // Palm centre (average of wrist [0] and middle-finger knuckle [9])
      const palmX = (lm[0].x + lm[9].x) * 0.5;
      const palmY = (lm[0].y + lm[9].y) * 0.5;
      const palmZ = (lm[0].z + lm[9].z) * 0.5;

      // Mirror X so moving your hand right moves particles right
      const normX = (1 - palmX) * 2 - 1;
      const normY = -(palmY * 2 - 1);
      const normZ = Math.max(-1, Math.min(1, -palmZ * 4));

      // Openness: average fingertip distance from wrist, normalised by palm size
      const palmSize = Math.hypot(lm[9].x - lm[0].x, lm[9].y - lm[0].y) + 0.001;
      const tipIndices = [4, 8, 12, 16, 20];
      let avgTipDist = 0;
      for (const idx of tipIndices) {
        avgTipDist += Math.hypot(lm[idx].x - lm[0].x, lm[idx].y - lm[0].y);
      }
      avgTipDist /= tipIndices.length;
      const openness = Math.max(
        0,
        Math.min(1, (avgTipDist / palmSize - 0.85) / 1.15),
      );

      // If only 1 hand is raised, always route it to rightHand (primary controller)
      // When 2 hands are raised, split using MediaPipe handedness (mirrored)
      const label = result.handednesses[i]?.[0]?.categoryName;
      const useRight = hands.length === 1 ? true : label === "Left";

      const target = useRight ? this.rightTarget : this.leftTarget;
      target.active = true;
      target.x = normX;
      target.y = normY;
      target.z = normZ;
      target.openness = openness;
    }
  }

  private smoothHand(
    hand: HandTelemetry,
    target: RawHandTarget,
    dt: number,
  ): void {
    hand.active = target.active;
    if (!target.active) {
      hand.velocity *= Math.exp(-8 * dt);
      return;
    }

    const alpha = 1 - Math.exp(-14 * dt);
    const prevX = hand.x;
    const prevY = hand.y;

    hand.x += (target.x - hand.x) * alpha;
    hand.y += (target.y - hand.y) * alpha;
    hand.z += (target.z - hand.z) * alpha;
    hand.openness += (target.openness - hand.openness) * alpha;

    const instantSpeed =
      dt > 0 ? Math.hypot(hand.x - prevX, hand.y - prevY) / dt : 0;
    const normalisedSpeed = Math.min(1, instantSpeed / 3.5);
    hand.velocity +=
      (normalisedSpeed - hand.velocity) * (1 - Math.exp(-10 * dt));
  }

  private drawWireframe(result: HandLandmarkerResult): void {
    const ctx = this.hudCtx;
    const w = this.hudCanvas.width;
    const h = this.hudCanvas.height;

    ctx.clearRect(0, 0, w, h);

    // Subtle dark wireframe grid
    ctx.strokeStyle = "rgba(255, 255, 255, 0.05)";
    ctx.lineWidth = 1;
    for (let x = w / 4; x < w; x += w / 4) {
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
      ctx.stroke();
    }
    for (let y = h / 4; y < h; y += h / 4) {
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();
    }

    const hands = result.landmarks;
    if (!hands || hands.length === 0) {
      this.drawIdleHud("TRACKING READY");
      return;
    }

    hands.forEach((landmarks: NormalizedLandmark[], handIdx: number) => {
      const isPrimary =
        hands.length === 1 ||
        result.handednesses[handIdx]?.[0]?.categoryName === "Left";
      const boneColour = isPrimary
        ? "rgba(80, 210, 255, 0.85)"
        : "rgba(255, 110, 210, 0.85)";
      const jointColour = isPrimary ? "#b8f0ff" : "#ffd0f0";

      // Draw bones (mirrored horizontally)
      ctx.strokeStyle = boneColour;
      ctx.lineWidth = 2.5;
      ctx.lineCap = "round";
      ctx.beginPath();
      for (const [a, b] of HAND_CONNECTIONS) {
        const ax = (1 - landmarks[a].x) * w;
        const ay = landmarks[a].y * h;
        const bx = (1 - landmarks[b].x) * w;
        const by = landmarks[b].y * h;
        ctx.moveTo(ax, ay);
        ctx.lineTo(bx, by);
      }
      ctx.stroke();

      // Draw joints
      ctx.fillStyle = jointColour;
      for (let i = 0; i < landmarks.length; i++) {
        const x = (1 - landmarks[i].x) * w;
        const y = landmarks[i].y * h;
        const radius = i === 0 || i === 4 || i === 8 ? 4.5 : 3;
        ctx.beginPath();
        ctx.arc(x, y, radius, 0, Math.PI * 2);
        ctx.fill();
      }
    });
  }

  private drawIdleHud(label: string): void {
    const ctx = this.hudCtx;
    const w = this.hudCanvas.width;
    const h = this.hudCanvas.height;

    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = "rgba(255, 255, 255, 0.35)";
    ctx.font = "600 18px system-ui, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(label, w / 2, h / 2);
  }

  dispose(): void {
    this.ready = false;
    this.landmarker?.close();
    this.landmarker = null;

    if (this.stream) {
      this.stream.getTracks().forEach((track) => track.stop());
      this.stream = null;
    }

    this.video.srcObject = null;
    this.hudCanvas.remove();
  }
}
