import {
  FilesetResolver,
  HolisticLandmarker,
  type HolisticLandmarkerResult,
  type NormalizedLandmark,
} from "@mediapipe/tasks-vision";
import type {
  HandTelemetry,
  PhosonicState,
  TrackingProvider,
} from "../core/state";

// Upper-body + arms pose skeleton (shoulders, elbows, wrists, torso)
const UPPER_POSE_CONNECTIONS: [number, number][] = [
  [11, 12], // Shoulders
  [11, 13],
  [13, 15], // Left arm (shoulder -> elbow -> wrist)
  [12, 14],
  [14, 16], // Right arm (shoulder -> elbow -> wrist)
  [11, 23],
  [12, 24], // Torso sides
  [23, 24], // Hips
];

// 21-point MediaPipe hand skeleton
const HAND_CONNECTIONS: [number, number][] = [
  [0, 1],
  [1, 2],
  [2, 3],
  [3, 4],
  [0, 5],
  [5, 6],
  [6, 7],
  [7, 8],
  [5, 9],
  [9, 10],
  [10, 11],
  [11, 12],
  [9, 13],
  [13, 14],
  [14, 15],
  [15, 16],
  [13, 17],
  [17, 18],
  [18, 19],
  [19, 20],
  [0, 17],
];

interface RawHandTarget {
  active: boolean;
  x: number;
  y: number;
  z: number;
  openness: number;
}

interface RawBodyTarget {
  active: boolean;
  distance: number;
  x: number;
  y: number;
  armSpan: number;
}

export class HolisticTracker implements TrackingProvider {
  private landmarker: HolisticLandmarker | null = null;
  private video: HTMLVideoElement;
  private stream: MediaStream | null = null;

  private hudCanvas: HTMLCanvasElement;
  private hudCtx: CanvasRenderingContext2D;

  private lastVideoTime = -1;
  private lastInferenceMs = 0;
  private lastCvMs = 0;
  private smoothedFps = 60;
  private ready = false;

  private bodyTarget: RawBodyTarget = {
    active: false,
    distance: 0.5,
    x: 0,
    y: 0,
    armSpan: 0.4,
  };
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
    this.hudCanvas.width = 640;
    this.hudCanvas.height = 360; // 16:9 HiDPI resolution
    document.body.appendChild(this.hudCanvas);

    const ctx = this.hudCanvas.getContext("2d");
    if (!ctx)
      throw new Error("Failed to initialise 2D context for tracking HUD");
    this.hudCtx = ctx;

    this.drawIdleHud("INITIALISING HOLISTIC...");
  }

  async init(): Promise<void> {
    try {
      const vision = await FilesetResolver.forVisionTasks("/wasm");
      this.landmarker = await HolisticLandmarker.createFromOptions(vision, {
        baseOptions: {
          modelAssetPath: "/models/holistic_landmarker.task",
          delegate: "GPU",
        },
        runningMode: "VIDEO",
        minPoseDetectionConfidence: 0.5,
        minPosePresenceConfidence: 0.5,
        minHandLandmarksConfidence: 0.5,
        minFaceDetectionConfidence: 0.5,
        outputFaceBlendshapes: false,
        outputPoseSegmentationMasks: false,
      });

      // Lighter 16:9 feed keeps GPU inference fast while retaining full-arm tracking
      this.stream = await navigator.mediaDevices.getUserMedia({
        video: {
          width: { ideal: 640 },
          height: { ideal: 360 },
          frameRate: { ideal: 30 },
        },
        audio: false,
      });

      this.video.srcObject = this.stream;
      await this.video.play();
      this.ready = true;
      this.drawIdleHud("STEP INTO FRAME");
    } catch (err) {
      console.warn("[HolisticTracker] Camera or MediaPipe unavailable:", err);
      this.drawIdleHud("CAMERA UNAVAILABLE");
    }
  }

  update(state: PhosonicState, dt: number): void {
    if (dt > 0) {
      this.smoothedFps += (1 / dt - this.smoothedFps) * 0.1;
    }
    if (!this.ready || !this.landmarker || this.video.readyState < 2) return;

    // 1. Run holistic inference at max ~15 FPS on fresh webcam frames
    const now = performance.now();
    if (
      this.video.currentTime !== this.lastVideoTime &&
      now - this.lastInferenceMs >= 66
    ) {
      this.lastVideoTime = this.video.currentTime;
      const timestampMs = Math.max(Math.floor(now), this.lastInferenceMs + 1);
      this.lastInferenceMs = timestampMs;

      const t0 = performance.now();
      const result = this.landmarker.detectForVideo(this.video, timestampMs);
      this.lastCvMs = performance.now() - t0;

      try {
        this.processResults(result);
        this.drawWireframe(result);
      } finally {
        (result as { close?: () => void }).close?.();
      }
    }

    // 2. Smoothly interpolate body & hand telemetry at full display FPS
    this.smoothBody(state, dt);
    this.smoothHand(state.leftHand, this.leftTarget, dt);
    this.smoothHand(state.rightHand, this.rightTarget, dt);

    // 3. Two-hand spread [0, 1]
    if (state.leftHand.active && state.rightHand.active) {
      const dist = Math.hypot(
        state.rightHand.x - state.leftHand.x,
        state.rightHand.y - state.leftHand.y,
      );
      const targetSpread = Math.min(1, dist / 1.8);
      state.handSpread +=
        (targetSpread - state.handSpread) * (1 - Math.exp(-8 * dt));
    }
  }

  private processResults(result: HolisticLandmarkerResult): void {
    const pose = result.poseLandmarks?.[0];
    const leftHand = result.leftHandLandmarks?.[0];
    const rightHand = result.rightHandLandmarks?.[0];

    // --- 1. Body & Distance from Pose ---
    if (pose && pose.length >= 25) {
      const lShoulder = pose[11];
      const rShoulder = pose[12];
      const lWrist = pose[15];
      const rWrist = pose[16];

      const shoulderWidth = Math.hypot(
        lShoulder.x - rShoulder.x,
        lShoulder.y - rShoulder.y,
      );
      // Map apparent shoulder width (~0.10 far -> ~0.46 close) into [0, 1]
      const distance = Math.max(0, Math.min(1, (shoulderWidth - 0.1) / 0.36));

      const torsoX = (1 - (lShoulder.x + rShoulder.x) * 0.5) * 2 - 1;
      const torsoY = -((lShoulder.y + rShoulder.y) * 0.5 * 2 - 1);

      const wristDist = Math.hypot(lWrist.x - rWrist.x, lWrist.y - rWrist.y);
      const armSpan = Math.max(
        0,
        Math.min(1, wristDist / (shoulderWidth * 3.8 + 0.001)),
      );

      this.bodyTarget.active = true;
      this.bodyTarget.distance = distance;
      this.bodyTarget.x = torsoX;
      this.bodyTarget.y = torsoY;
      this.bodyTarget.armSpan = armSpan;
    } else {
      this.bodyTarget.active = false;
    }

    // --- 2. Hands (with automatic pose-wrist fallback at distance / high speed) ---
    this.extractHand(this.rightTarget, rightHand, pose?.[16]);
    this.extractHand(this.leftTarget, leftHand, pose?.[15]);
  }

  private extractHand(
    target: RawHandTarget,
    handLandmarks?: NormalizedLandmark[],
    fallbackWrist?: NormalizedLandmark,
  ): void {
    if (handLandmarks && handLandmarks.length === 21) {
      const palmX = (handLandmarks[0].x + handLandmarks[9].x) * 0.5;
      const palmY = (handLandmarks[0].y + handLandmarks[9].y) * 0.5;
      const palmZ = (handLandmarks[0].z + handLandmarks[9].z) * 0.5;

      const palmSize =
        Math.hypot(
          handLandmarks[9].x - handLandmarks[0].x,
          handLandmarks[9].y - handLandmarks[0].y,
        ) + 0.001;

      const tips = [4, 8, 12, 16, 20];
      let avgTipDist = 0;
      for (const idx of tips) {
        avgTipDist += Math.hypot(
          handLandmarks[idx].x - handLandmarks[0].x,
          handLandmarks[idx].y - handLandmarks[0].y,
        );
      }
      avgTipDist /= tips.length;

      target.active = true;
      target.x = (1 - palmX) * 2 - 1;
      target.y = -(palmY * 2 - 1);
      target.z = Math.max(-1, Math.min(1, -palmZ * 4));
      target.openness = Math.max(
        0,
        Math.min(1, (avgTipDist / palmSize - 0.85) / 1.15),
      );
      return;
    }

    // Fallback to pose wrist if hand is too far or moving too fast for finger lock
    if (fallbackWrist && (fallbackWrist.visibility ?? 1) > 0.55) {
      target.active = true;
      target.x = (1 - fallbackWrist.x) * 2 - 1;
      target.y = -(fallbackWrist.y * 2 - 1);
      target.z = Math.max(-1, Math.min(1, -fallbackWrist.z * 1.5));
      return;
    }

    target.active = false;
  }

  private smoothBody(state: PhosonicState, dt: number): void {
    state.body.active = this.bodyTarget.active;
    if (!this.bodyTarget.active) return;

    const alpha = 1 - Math.exp(-8 * dt);
    state.body.distance +=
      (this.bodyTarget.distance - state.body.distance) * alpha;
    state.body.x += (this.bodyTarget.x - state.body.x) * alpha;
    state.body.y += (this.bodyTarget.y - state.body.y) * alpha;
    state.body.armSpan +=
      (this.bodyTarget.armSpan - state.body.armSpan) * alpha;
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

  private drawWireframe(result: HolisticLandmarkerResult): void {
    const ctx = this.hudCtx;
    const w = this.hudCanvas.width;
    const h = this.hudCanvas.height;

    ctx.clearRect(0, 0, w, h);

    // Subtle HUD grid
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

    const pose = result.poseLandmarks?.[0];
    const rightHand = result.rightHandLandmarks?.[0];
    const leftHand = result.leftHandLandmarks?.[0];

    if (!pose && !rightHand && !leftHand) {
      this.drawIdleHud("TRACKING READY");
      return;
    }

    // 1. Draw upper-body & arms wireframe
    if (pose && pose.length >= 25) {
      ctx.strokeStyle = "rgba(255, 255, 255, 0.45)";
      ctx.lineWidth = 2.5;
      ctx.lineCap = "round";
      ctx.beginPath();
      for (const [a, b] of UPPER_POSE_CONNECTIONS) {
        if ((pose[a].visibility ?? 1) < 0.4 || (pose[b].visibility ?? 1) < 0.4)
          continue;
        ctx.moveTo((1 - pose[a].x) * w, pose[a].y * h);
        ctx.lineTo((1 - pose[b].x) * w, pose[b].y * h);
      }
      ctx.stroke();

      // Head anchor dot (nose) + shoulder/elbow/wrist joints
      ctx.fillStyle = "rgba(255, 255, 255, 0.75)";
      for (const idx of [0, 11, 12, 13, 14, 15, 16]) {
        if ((pose[idx].visibility ?? 1) < 0.4) continue;
        ctx.beginPath();
        ctx.arc(
          (1 - pose[idx].x) * w,
          pose[idx].y * h,
          idx === 0 ? 5 : 3.5,
          0,
          Math.PI * 2,
        );
        ctx.fill();
      }
    }

    // 2. Draw right hand (cyan) and left hand (magenta)
    if (rightHand)
      this.drawHandSkeleton(
        ctx,
        rightHand,
        w,
        h,
        "rgba(80, 210, 255, 0.9)",
        "#b8f0ff",
      );
    if (leftHand)
      this.drawHandSkeleton(
        ctx,
        leftHand,
        w,
        h,
        "rgba(255, 110, 210, 0.9)",
        "#ffd0f0",
      );

    // 3. Subtle proximity bar at bottom of HUD
    if (this.bodyTarget.active) {
      const barW = Math.round(this.bodyTarget.distance * (w - 24));
      ctx.fillStyle = "rgba(255, 255, 255, 0.12)";
      ctx.fillRect(12, h - 16, w - 24, 5);
      ctx.fillStyle = "rgba(80, 210, 255, 0.75)";
      ctx.fillRect(12, h - 16, barW, 5);
    }

    // 4. Live performance readout
    this.drawPerfOverlay();
  }

  private drawHandSkeleton(
    ctx: CanvasRenderingContext2D,
    landmarks: NormalizedLandmark[],
    w: number,
    h: number,
    boneColour: string,
    jointColour: string,
  ): void {
    ctx.strokeStyle = boneColour;
    ctx.lineWidth = 2;
    ctx.lineCap = "round";
    ctx.beginPath();
    for (const [a, b] of HAND_CONNECTIONS) {
      ctx.moveTo((1 - landmarks[a].x) * w, landmarks[a].y * h);
      ctx.lineTo((1 - landmarks[b].x) * w, landmarks[b].y * h);
    }
    ctx.stroke();

    ctx.fillStyle = jointColour;
    for (let i = 0; i < landmarks.length; i++) {
      ctx.beginPath();
      ctx.arc(
        (1 - landmarks[i].x) * w,
        landmarks[i].y * h,
        i === 0 || i === 8 ? 3.5 : 2,
        0,
        Math.PI * 2,
      );
      ctx.fill();
    }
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

    if (this.ready) {
      this.drawPerfOverlay();
    }
  }

  private drawPerfOverlay(): void {
    const ctx = this.hudCtx;
    ctx.fillStyle = "rgba(255, 255, 255, 0.55)";
    ctx.font = "600 16px monospace";
    ctx.textAlign = "left";
    ctx.textBaseline = "top";
    ctx.fillText(
      `${Math.round(this.smoothedFps)} FPS | CV ${Math.round(this.lastCvMs)}ms`,
      12,
      10,
    );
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
