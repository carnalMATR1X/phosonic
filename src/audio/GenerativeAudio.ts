import * as Tone from "tone";
import type { AudioProvider, PhosonicState } from "../core/state";

const BASE_BPM = 174;
const KIT_COUNT = 3;

interface SynthKit {
  pad: Tone.Player;
  padGain: Tone.Gain;
  keys: Tone.Player;
  keysGain: Tone.Gain;
  arp: Tone.Player;
  arpGain: Tone.Gain;
  lead: Tone.Player;
  leadGain: Tone.Gain;
}

export class GenerativeAudio implements AudioProvider {
  private isRunning = false;
  private samplesLoaded = false;
  private step = 0;
  private activeKit = 0;

  // Smoothed holistic macro controls
  private intensity = 0.6; // Right hand Y: 0 = Intro/Pad, 0.5 = Roller, 1 = Peak Drop
  private euphoria = 0.55; // Right hand X: 0 = Dark/Gritty, 1 = Bright/Euphoric
  private leadLevel = 0.65; // Left hand Y:  Lead & ARP spotlight
  private breakdown = 0.0; // Right fist:   1 = DJ high-pass + riser + snare buildup
  private wasInBreakdown = false;
  private echoWash = 0.0; // Left fist:    1 = Wide trance ping-pong delay trails
  private proximity = 0.7; // Body distance: 0 = Festival reverb, 1 = Dry club punch
  private armSpan = 0.5; // Arm span:     0 = 170 BPM, 0.5 = 174 BPM, 1 = 178 BPM

  private controlTimer = 0;
  private rightSwipeCooldown = 0;
  private leftSwipeCooldown = 0;
  private lastBpm = BASE_BPM;

  // Master & Sidechain buses
  private djHighPass: Tone.Filter;
  private masterFilter: Tone.Filter;
  private masterComp: Tone.Compressor;
  private limiter: Tone.Limiter;
  private analyser: Tone.Analyser;
  private sidechainGain: Tone.Gain;

  // Drum bus
  private drumBus: Tone.Compressor;
  private drumClip: Tone.Distortion;

  // FX & Synth buses
  private reverb: Tone.Reverb;
  private delay: Tone.PingPongDelay;
  private bassDrive: Tone.Distortion;
  private synthFilter: Tone.Filter;

  // Multi-kit Drums
  private kicks: Tone.Player[] = [];
  private kickGain: Tone.Gain;
  private snares: Tone.Player[] = [];
  private snareGain: Tone.Gain;
  private ghostSnare: Tone.Player;
  private ghostSnareGain: Tone.Gain;
  private hihat: Tone.Player;
  private hihatGain: Tone.Gain;
  private rides: Tone.Player[] = [];
  private rideGain: Tone.Gain;
  private shaker: Tone.Player;
  private shakerGain: Tone.Gain;

  // Rotating FX pools
  private risers: Tone.Player[] = [];
  private activeRiser: Tone.Player | null = null;
  private impacts: Tone.Player[] = [];
  private sweeps: Tone.Player[] = [];
  private miscFx: Tone.Player[] = [];

  // Sampled D&B Bass layer
  private bassLoop: Tone.Player;
  private bassLoopGain: Tone.Gain;
  private bassStab: Tone.Player;
  private bassStabGain: Tone.Gain;
  private bassRoll: Tone.Player;
  private bassRollGain: Tone.Gain;

  // 3 Switchable 4-Bar Synth Kits
  private kits: SynthKit[] = [];

  private loop: Tone.Loop;

  constructor() {
    // 1. Master signal chain
    this.analyser = new Tone.Analyser("fft", 64);
    this.limiter = new Tone.Limiter(-0.5).toDestination();
    this.limiter.connect(this.analyser);

    this.masterComp = new Tone.Compressor({
      threshold: -14,
      ratio: 3.5,
      attack: 0.004,
      release: 0.075,
    }).connect(this.limiter);

    this.masterFilter = new Tone.Filter({
      type: "lowpass",
      frequency: 19000,
      Q: 0.8,
    }).connect(this.masterComp);

    this.djHighPass = new Tone.Filter({
      type: "highpass",
      frequency: 24,
      Q: 1.5,
    }).connect(this.masterFilter);

    // 2. Sidechain bus (bass + synth stems duck crisply around kicks & snares)
    this.sidechainGain = new Tone.Gain(1).connect(this.djHighPass);

    // 3. Drum bus (club glue, bypasses sidechain)
    this.drumClip = new Tone.Distortion({
      distortion: 0.12,
      wet: 0.28,
    }).connect(this.djHighPass);
    this.drumBus = new Tone.Compressor({
      threshold: -16,
      ratio: 4.5,
      attack: 0.003,
      release: 0.06,
    }).connect(this.drumClip);

    // 4. Spatial & Grit FX
    this.reverb = new Tone.Reverb({ decay: 2.4, wet: 0.12 }).connect(
      this.sidechainGain,
    );
    this.delay = new Tone.PingPongDelay({
      delayTime: "8n.",
      feedback: 0.3,
      wet: 0.14,
    }).connect(this.reverb);

    this.synthFilter = new Tone.Filter({
      type: "lowpass",
      frequency: 14000,
      Q: 1.0,
    }).connect(this.delay);

    this.bassDrive = new Tone.Distortion({
      distortion: 0.45,
      wet: 0.25,
    }).connect(this.sidechainGain);

    // 5. Drum Players
    this.kickGain = new Tone.Gain(1).connect(this.drumBus);
    this.kicks = [
      new Tone.Player().connect(this.kickGain),
      new Tone.Player().connect(this.kickGain),
    ];
    this.kicks.forEach((p) => (p.volume.value = -1));

    this.snareGain = new Tone.Gain(1).connect(this.drumBus);
    this.snares = [
      new Tone.Player().connect(this.snareGain),
      new Tone.Player().connect(this.snareGain),
    ];
    this.snares.forEach((p) => (p.volume.value = -1.5));

    this.ghostSnareGain = new Tone.Gain(0.4).connect(this.drumBus);
    this.ghostSnare = new Tone.Player().connect(this.ghostSnareGain);
    this.ghostSnare.volume.value = -6;

    this.hihatGain = new Tone.Gain(0.8).connect(this.drumBus);
    this.hihat = new Tone.Player().connect(this.hihatGain);
    this.hihat.volume.value = -7;

    this.rideGain = new Tone.Gain(0.75).connect(this.drumBus);
    this.rides = [
      new Tone.Player().connect(this.rideGain),
      new Tone.Player().connect(this.rideGain),
    ];
    this.rides.forEach((p) => (p.volume.value = -8.5));

    this.shakerGain = new Tone.Gain(0).connect(this.drumBus);
    this.shaker = new Tone.Player({ loop: true }).connect(this.shakerGain);
    this.shaker.volume.value = -6;

    // 6. Rotating FX Pools (bypass sidechain & DJ highpass so transitions hit clean)
    for (let i = 0; i < 3; i++) {
      const riser = new Tone.Player().connect(this.masterComp);
      riser.volume.value = -7;
      this.risers.push(riser);

      const impact = new Tone.Player().connect(this.masterComp);
      impact.volume.value = -6.5;
      this.impacts.push(impact);

      const sweep = new Tone.Player().connect(this.masterComp);
      sweep.volume.value = -8;
      this.sweeps.push(sweep);

      const misc = new Tone.Player().connect(this.reverb);
      misc.volume.value = -8;
      this.miscFx.push(misc);
    }

    // 7. Sampled Bass Layer
    this.bassLoopGain = new Tone.Gain(0).connect(this.bassDrive);
    this.bassLoop = new Tone.Player({ loop: true }).connect(this.bassLoopGain);
    this.bassLoop.volume.value = -4.5;

    this.bassStabGain = new Tone.Gain(0.85).connect(this.bassDrive);
    this.bassStab = new Tone.Player().connect(this.bassStabGain);
    this.bassStab.volume.value = -5.5;

    this.bassRollGain = new Tone.Gain(0.85).connect(this.bassDrive);
    this.bassRoll = new Tone.Player().connect(this.bassRollGain);
    this.bassRoll.volume.value = -6;

    // 8. Three 4-Bar Synced Synth Stem Kits
    for (let k = 0; k < KIT_COUNT; k++) {
      const padGain = new Tone.Gain(0).connect(this.synthFilter);
      const pad = new Tone.Player({ loop: true }).connect(padGain);
      pad.volume.value = -9.5;

      const keysGain = new Tone.Gain(0).connect(this.synthFilter);
      const keys = new Tone.Player({ loop: true }).connect(keysGain);
      keys.volume.value = -8.5;

      const arpGain = new Tone.Gain(0).connect(this.synthFilter);
      const arp = new Tone.Player({ loop: true }).connect(arpGain);
      arp.volume.value = -7.5;

      const leadGain = new Tone.Gain(0).connect(this.synthFilter);
      const lead = new Tone.Player({ loop: true }).connect(leadGain);
      lead.volume.value = -6.5;

      this.kits.push({
        pad,
        padGain,
        keys,
        keysGain,
        arp,
        arpGain,
        lead,
        leadGain,
      });
    }

    this.loop = new Tone.Loop((time) => {
      this.triggerStep(time);
    }, "16n");
  }

  /** Hot-swap between the 3 full 4-bar synth kits (0, 1, 2) live */
  setKit(index: number): void {
    const clamped = Math.max(0, Math.min(KIT_COUNT - 1, index));
    if (clamped === this.activeKit) return;
    this.activeKit = clamped;
    this.triggerRandom(this.sweeps);
    console.info(`[Phosonic Audio] Switched to Synth Kit 0${clamped + 1}`);
  }

  private async tryLoad(player: Tone.Player, url: string): Promise<boolean> {
    try {
      const res = await fetch(url, { method: "HEAD" });
      if (!res.ok) return false;
      await player.load(url);
      return true;
    } catch {
      return false;
    }
  }

  private async loadSamples(): Promise<void> {
    if (this.samplesLoaded) return;
    this.samplesLoaded = true;

    const jobs: Promise<boolean>[] = [
      this.tryLoad(this.kicks[0], "/audio/kick-01.wav"),
      this.tryLoad(this.kicks[1], "/audio/kick-02.wav"),
      this.tryLoad(this.snares[0], "/audio/snare-01.wav"),
      this.tryLoad(this.snares[1], "/audio/snare-02.wav"),
      this.tryLoad(this.ghostSnare, "/audio/snare-ghost.wav"),
      this.tryLoad(this.hihat, "/audio/hihat.wav"),
      this.tryLoad(this.rides[0], "/audio/ride-01.wav"),
      this.tryLoad(this.rides[1], "/audio/ride-02.wav"),
      this.tryLoad(this.shaker, "/audio/shaker.wav"),
      this.tryLoad(this.bassLoop, "/audio/bass-loop.wav"),
      this.tryLoad(this.bassStab, "/audio/bass-stab.wav"),
      this.tryLoad(this.bassRoll, "/audio/bass-roll.wav"),
    ];

    for (let i = 0; i < 3; i++) {
      const n = `0${i + 1}`;
      jobs.push(
        this.tryLoad(this.risers[i], `/audio/riser-${n}.wav`),
        this.tryLoad(this.impacts[i], `/audio/impact-${n}.wav`),
        this.tryLoad(this.sweeps[i], `/audio/sweep-${n}.wav`),
        this.tryLoad(this.miscFx[i], `/audio/misc-${n}.wav`),
        this.tryLoad(this.kits[i].pad, `/audio/pad-${n}.wav`),
        this.tryLoad(this.kits[i].keys, `/audio/keys-${n}.wav`),
        this.tryLoad(this.kits[i].arp, `/audio/arp-${n}.wav`),
        this.tryLoad(this.kits[i].lead, `/audio/lead-${n}.wav`),
      );
    }

    const results = await Promise.all(jobs);
    const loadedCount = results.filter(Boolean).length;
    console.info(
      `[Phosonic Audio] Loaded ${loadedCount}/${results.length} samples`,
    );
  }

  private triggerRandom(pool: Tone.Player[]): Tone.Player | null {
    const ready = pool.filter((p) => p.loaded);
    if (ready.length === 0) return null;
    const pick = ready[Math.floor(Math.random() * ready.length)];
    pick.start(Tone.now());
    return pick;
  }

  private duckSidechain(time: number, depth = 0.14, release = 0.11): void {
    const param = this.sidechainGain.gain;
    param.cancelScheduledValues(time);
    param.setValueAtTime(1.0, time);
    param.linearRampToValueAtTime(depth, time + 0.004);
    param.linearRampToValueAtTime(1.0, time + release);
  }

  private triggerKick(time: number, velocity: number): void {
    this.duckSidechain(time, 0.12, 0.12);
    // Swap between Kick 01 (left/gritty) and Kick 02 (right/bright)
    const idx = this.euphoria > 0.55 && this.kicks[1].loaded ? 1 : 0;
    const player = this.kicks[idx];
    if (player.loaded) {
      this.kickGain.gain.setValueAtTime(velocity, time);
      player.start(time);
    }
  }

  private triggerSnare(time: number, velocity: number, sidechain = true): void {
    if (sidechain) this.duckSidechain(time, 0.24, 0.09);
    const idx = this.euphoria > 0.55 && this.snares[1].loaded ? 1 : 0;
    const player = this.snares[idx];
    if (player.loaded) {
      this.snareGain.gain.setValueAtTime(velocity, time);
      player.start(time);
    }
  }

  private triggerStep(time: number): void {
    const barStep = this.step % 16;
    const barInPhrase = Math.floor(this.step / 16) % 8;
    const i = this.intensity;
    const isBreakdown = this.breakdown > 0.55;

    // Automatic 8-bar transition sweep right before the phrase turns over
    if (!isBreakdown && i > 0.4 && barInPhrase === 4 && barStep === 0) {
      const readySweeps = this.sweeps.filter((p) => p.loaded);
      if (readySweeps.length > 0 && Math.random() < 0.65) {
        readySweeps[Math.floor(Math.random() * readySweeps.length)].start(time);
      }
    }

    // --- 1. DJ FIST BREAKDOWN (Tightening snare roll over active riser) ---
    if (isBreakdown) {
      const rollRate = i > 0.6 ? 1 : 2;
      if (barStep % rollRate === 0) {
        const swell = 0.35 + (barStep / 16) * 0.65;
        this.triggerSnare(time, swell, false);
      }
      this.step++;
      return;
    }

    // --- 2. 174 BPM DANCEFLOOR 2-STEP BREAKBEAT ---
    if (i >= 0.25) {
      if (barStep === 0 || barStep === 10) {
        this.triggerKick(time, 0.85 + i * 0.15);
      } else if (i > 0.76 && barStep === 14 && barInPhrase % 4 === 3) {
        this.triggerKick(time, 0.72);
      }

      if (barStep === 4 || barStep === 12) {
        this.triggerSnare(time, 0.88 + i * 0.12, true);
      } else if (
        this.ghostSnare.loaded &&
        i > 0.45 &&
        (barStep === 7 || barStep === 9 || barStep === 15) &&
        Math.random() < 0.58
      ) {
        this.ghostSnareGain.gain.setValueAtTime(0.32 + i * 0.2, time);
        this.ghostSnare.start(time);
      }
    }

    // --- 3. HI-HATS & PEAK-DROP RIDES ---
    if (this.hihat.loaded && i >= 0.18) {
      if (barStep % 2 === 0) {
        const accent = barStep % 4 === 2 ? 0.92 : 0.55;
        this.hihatGain.gain.setValueAtTime(accent * (0.55 + i * 0.45), time);
        this.hihat.start(time);
      } else if (i > 0.65 && Math.random() < 0.6) {
        this.hihatGain.gain.setValueAtTime(0.32, time);
        this.hihat.start(time);
      }
    }

    if (i > 0.68 && barStep % 2 === 0) {
      const rideIdx = this.euphoria > 0.5 && this.rides[1].loaded ? 1 : 0;
      const ride = this.rides[rideIdx];
      if (ride.loaded) {
        this.rideGain.gain.setValueAtTime(
          barStep % 4 === 0 ? 0.72 : 0.38,
          time,
        );
        ride.start(time);
      }
    }

    // --- 4. PUNCHY SAMPLED BASS STABS (layered on top of the 1-bar bass loop) ---
    if (i > 0.55 && this.euphoria < 0.65) {
      if (barStep === 6 && this.bassStab.loaded && Math.random() < 0.65) {
        this.bassStabGain.gain.setValueAtTime(
          0.55 + (1 - this.euphoria) * 0.4,
          time,
        );
        this.bassStab.start(time);
      } else if (
        barStep === 12 &&
        barInPhrase % 2 === 1 &&
        this.bassRoll.loaded &&
        Math.random() < 0.5
      ) {
        this.bassRollGain.gain.setValueAtTime(0.6, time);
        this.bassRoll.start(time);
      }
    }

    this.step++;
  }

  async start(): Promise<void> {
    if (this.isRunning) return;
    await Tone.start();
    await this.loadSamples();

    const transport = Tone.getTransport();
    transport.bpm.value = BASE_BPM;

    // Phase-lock all 1-bar & 4-bar loops to Transport bar 0
    if (this.shaker.loaded) this.shaker.sync().start(0);
    if (this.bassLoop.loaded) this.bassLoop.sync().start(0);

    for (const kit of this.kits) {
      if (kit.pad.loaded) kit.pad.sync().start(0);
      if (kit.keys.loaded) kit.keys.sync().start(0);
      if (kit.arp.loaded) kit.arp.sync().start(0);
      if (kit.lead.loaded) kit.lead.sync().start(0);
    }

    this.loop.start(0);
    transport.start();
    this.isRunning = true;
  }

  update(state: PhosonicState, dt: number): void {
    if (!this.isRunning) return;

    const smooth = 1 - Math.exp(-6 * dt);

    // 1. Read holistic telemetry
    if (state.rightHand.active) {
      const targetIntensity = (state.rightHand.y + 1) * 0.5;
      const targetEuphoria = (state.rightHand.x + 1) * 0.5;
      const targetBreakdown = state.rightHand.openness < 0.35 ? 1 : 0;

      this.intensity += (targetIntensity - this.intensity) * smooth;
      this.euphoria += (targetEuphoria - this.euphoria) * smooth;
      this.breakdown +=
        (targetBreakdown - this.breakdown) * (1 - Math.exp(-10 * dt));
    } else {
      this.breakdown += (0 - this.breakdown) * smooth;
    }

    // Launch rotating riser on fist clench; slam rotating impact on drop release
    const inBreakdownNow = this.breakdown > 0.55;
    if (inBreakdownNow && !this.wasInBreakdown) {
      this.activeRiser = this.triggerRandom(this.risers);
    } else if (!inBreakdownNow && this.wasInBreakdown) {
      if (this.activeRiser?.state === "started") this.activeRiser.stop();
      this.activeRiser = null;
      this.triggerRandom(this.impacts);
    }
    this.wasInBreakdown = inBreakdownNow;

    if (state.leftHand.active) {
      const targetLead = (state.leftHand.y + 1) * 0.5;
      const targetEcho = state.leftHand.openness < 0.35 ? 1 : 0;

      this.leadLevel += (targetLead - this.leadLevel) * smooth;
      this.echoWash += (targetEcho - this.echoWash) * smooth;
    } else {
      this.leadLevel += (0.55 - this.leadLevel) * (1 - Math.exp(-2 * dt));
      this.echoWash += (0 - this.echoWash) * smooth;
    }

    if (state.body.active) {
      this.proximity += (state.body.distance - this.proximity) * smooth;
      this.armSpan += (state.body.armSpan - this.armSpan) * smooth;
    }

    // 2. Kinetic swipes: right whip = Impact, left whip = Misc FX ear-candy
    this.rightSwipeCooldown = Math.max(0, this.rightSwipeCooldown - dt);
    this.leftSwipeCooldown = Math.max(0, this.leftSwipeCooldown - dt);

    if (state.rightHand.velocity > 0.75 && this.rightSwipeCooldown === 0) {
      this.rightSwipeCooldown = 1.4;
      this.triggerRandom(this.impacts);
    }
    if (state.leftHand.velocity > 0.75 && this.leftSwipeCooldown === 0) {
      this.leftSwipeCooldown = 1.4;
      this.triggerRandom(this.miscFx);
    }

    // 3. Throttled Web Audio updates (20 Hz, zero Timeline leaks)
    this.controlTimer += dt;
    if (this.controlTimer >= 0.05) {
      this.controlTimer = 0;

      // Sync BPM & playback rates across all loops: 170 -> 178 BPM via arm span
      const targetBpm = Math.round((170 + this.armSpan * 8) * 2) / 2;
      if (Math.abs(targetBpm - this.lastBpm) >= 0.5) {
        this.lastBpm = targetBpm;
        Tone.getTransport().bpm.value = targetBpm;
        const rate = targetBpm / BASE_BPM;

        this.shaker.playbackRate = rate;
        this.bassLoop.playbackRate = rate;
        this.risers.forEach((p) => (p.playbackRate = rate));
        this.sweeps.forEach((p) => (p.playbackRate = rate));
        this.kits.forEach((k) => {
          k.pad.playbackRate = rate;
          k.keys.playbackRate = rate;
          k.arp.playbackRate = rate;
          k.lead.playbackRate = rate;
        });
      }

      // Dynamic stem mixer: crossfade active kit's 4 layers cleanly
      const i = this.intensity;
      const isBreak = this.breakdown > 0.5;

      // 1-bar shaker & bass loop lock in above intro threshold, drop out on fist breakdown
      this.shakerGain.gain.value =
        isBreak || i < 0.35 ? 0 : Math.min(1, (i - 0.3) * 1.6);
      this.bassLoopGain.gain.value =
        isBreak || i < 0.26 ? 0 : Math.min(1, 0.45 + i * 0.55);

      // Compute target gains for active kit's PAD, Keys, ARP, Lead
      const padVol = isBreak ? 0.85 : Math.max(0.15, 0.9 - i * 0.65);
      const keysVol = isBreak
        ? 0.5
        : Math.max(0.1, (1 - Math.abs(i - 0.45) * 1.6) * 0.9);
      const arpVol =
        i < 0.25
          ? 0
          : Math.min(1, (i - 0.2) * 1.1 * (0.4 + this.leadLevel * 0.6));
      const leadVol = isBreak
        ? 0.2
        : Math.min(
            1,
            Math.max(0, this.leadLevel * 0.75 + this.euphoria * 0.45 - 0.25),
          );

      for (let k = 0; k < KIT_COUNT; k++) {
        const kit = this.kits[k];
        const active = k === this.activeKit ? 1 : 0;
        kit.padGain.gain.value = active * padVol;
        kit.keysGain.gain.value = active * keysVol;
        kit.arpGain.gain.value = active * arpVol;
        kit.leadGain.gain.value = active * leadVol;
      }

      // DJ High-Pass: 24 Hz (full sub) -> 1,050 Hz (fist breakdown)
      this.djHighPass.frequency.value = 24 + this.breakdown * 1026;

      // Keep master wide open (19 kHz) above intro zone
      this.masterFilter.frequency.value =
        i < 0.3 ? 1400 + (i / 0.3) * 17600 : 19000;

      // Synth bus filter opens with Left Hand Y + Euphoria
      const synthBright = Math.min(
        1,
        this.leadLevel * 0.6 + this.euphoria * 0.4,
      );
      this.synthFilter.frequency.value = 1400 * Math.pow(13, synthBright);

      // Bass drive climbs on the left side (Kanine/Friction grit)
      this.bassDrive.wet.value = Math.min(
        0.75,
        0.1 + (1 - this.euphoria) * 0.55,
      );

      // Standing further back swells festival reverb; close = tight club punch
      const farReverb = (1 - this.proximity) * 0.42;
      this.reverb.wet.value = Math.min(
        0.7,
        0.08 + farReverb + this.breakdown * 0.22,
      );

      // Left fist cranks up dub/trance ping-pong delay trails
      this.delay.wet.value = Math.min(
        0.65,
        0.08 + this.euphoria * 0.16 + this.echoWash * 0.45,
      );
      this.delay.feedback.value = Math.min(0.76, 0.25 + this.echoWash * 0.48);
    }

    // 4. Read 64-bin FFT & smooth for visual reactivity
    const bins = this.analyser.getValue() as Float32Array;
    const rawLow = this.averageBand(bins, 0, 4);
    const rawMid = this.averageBand(bins, 5, 18);
    const rawHigh = this.averageBand(bins, 19, 44);

    const fftSmooth = 1 - Math.exp(-16 * dt);
    state.audio.low += (rawLow - state.audio.low) * fftSmooth;
    state.audio.mid += (rawMid - state.audio.mid) * fftSmooth;
    state.audio.high += (rawHigh - state.audio.high) * fftSmooth;
    state.audio.energy =
      state.audio.low * 0.5 + state.audio.mid * 0.35 + state.audio.high * 0.15;
    state.audio.bpm = this.lastBpm;
  }

  private averageBand(bins: Float32Array, start: number, end: number): number {
    let sum = 0;
    const count = end - start + 1;
    for (let i = start; i <= end; i++) {
      const normalised = (bins[i] + 80) / 62;
      sum += Math.max(0, Math.min(1, normalised));
    }
    return sum / count;
  }

  dispose(): void {
    this.isRunning = false;
    const transport = Tone.getTransport();
    transport.stop();
    transport.cancel();

    this.loop.dispose();
    this.kicks.forEach((p) => p.dispose());
    this.kickGain.dispose();
    this.snares.forEach((p) => p.dispose());
    this.snareGain.dispose();
    this.ghostSnare.dispose();
    this.ghostSnareGain.dispose();
    this.hihat.dispose();
    this.hihatGain.dispose();
    this.rides.forEach((p) => p.dispose());
    this.rideGain.dispose();
    this.shaker.dispose();
    this.shakerGain.dispose();

    this.risers.forEach((p) => p.dispose());
    this.impacts.forEach((p) => p.dispose());
    this.sweeps.forEach((p) => p.dispose());
    this.miscFx.forEach((p) => p.dispose());

    this.bassLoop.dispose();
    this.bassLoopGain.dispose();
    this.bassStab.dispose();
    this.bassStabGain.dispose();
    this.bassRoll.dispose();
    this.bassRollGain.dispose();

    this.kits.forEach((k) => {
      k.pad.dispose();
      k.padGain.dispose();
      k.keys.dispose();
      k.keysGain.dispose();
      k.arp.dispose();
      k.arpGain.dispose();
      k.lead.dispose();
      k.leadGain.dispose();
    });

    this.drumBus.dispose();
    this.drumClip.dispose();
    this.bassDrive.dispose();
    this.synthFilter.dispose();
    this.delay.dispose();
    this.reverb.dispose();
    this.sidechainGain.dispose();
    this.djHighPass.dispose();
    this.masterFilter.dispose();
    this.masterComp.dispose();
    this.limiter.dispose();
    this.analyser.dispose();
  }
}
