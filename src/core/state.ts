export interface HandTelemetry {
  active: boolean;
  /** Normalised coordinates in range [-1, 1] */
  x: number;
  y: number;
  z: number;
  /** 0 = pinched/fist, 1 = open palm */
  openness: number;
  /** Smoothed movement speed [0, 1] */
  velocity: number;
}

export interface BodyTelemetry {
  active: boolean;
  /** Apparent proximity to camera based on shoulder width: 0 = far, 1 = close */
  distance: number;
  /** Torso centre in normalised coordinates [-1, 1] */
  x: number;
  y: number;
  /** Normalised wrist-to-wrist arm span [0, 1] */
  armSpan: number;
}

export interface AudioTelemetry {
  /** Normalised FFT band energies in range [0, 1] */
  low: number;
  mid: number;
  high: number;
  energy: number;
  bpm: number;
}

export interface PhosonicState {
  audio: AudioTelemetry;
  body: BodyTelemetry;
  leftHand: HandTelemetry;
  rightHand: HandTelemetry;
  /** Distance between hands (0 to 1), useful for tempo or spread */
  handSpread: number;
}

export function createInitialState(): PhosonicState {
  return {
    audio: { low: 0, mid: 0, high: 0, energy: 0, bpm: 118 },
    body: { active: false, distance: 0.5, x: 0, y: 0, armSpan: 0.4 },
    leftHand: { active: false, x: 0, y: 0, z: 0, openness: 1, velocity: 0 },
    rightHand: { active: false, x: 0, y: 0, z: 0, openness: 1, velocity: 0 },
    handSpread: 0.5,
  };
}

export interface TrackingProvider {
  init(): Promise<void>;
  update(state: PhosonicState, dt: number): void;
  dispose(): void;
}

export interface AudioProvider {
  start(): Promise<void>;
  update(state: PhosonicState, dt: number): void;
  dispose(): void;
}
