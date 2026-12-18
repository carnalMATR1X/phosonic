// @ts-ignore: Vite handles CSS imports during bundling.
import "./styles.css";
import { createInitialState } from "./core/state";
import { ParticleEngine } from "./visuals/ParticleEngine";
import { GenerativeAudio } from "./audio/GenerativeAudio";
import { HolisticTracker } from "./tracking/HolisticTracker";

const state = createInitialState();
const engine = new ParticleEngine(document.body);
const audio = new GenerativeAudio();
const tracker = new HolisticTracker();

let rafId = 0;
let lastTime = performance.now();

// Hot-swap between the 3 synced 4-bar synth kits with keys 1, 2, 3
const onKeyDown = (e: KeyboardEvent) => {
  if (e.key === "1") audio.setKit(0);
  else if (e.key === "2") audio.setKit(1);
  else if (e.key === "3") audio.setKit(2);
};
window.addEventListener("keydown", onKeyDown);

function setupAudioGate() {
  const overlay = document.createElement("div");
  overlay.id = "start-overlay";
  overlay.textContent = "Click or press Space to initialise Phosonic";
  document.body.appendChild(overlay);

  const unlock = async () => {
    await audio.start();
    overlay.classList.add("hidden");
    window.removeEventListener("keydown", onSpace);
  };

  const onSpace = (e: KeyboardEvent) => {
    if (e.code === "Space") void unlock();
  };

  overlay.addEventListener("click", unlock, { once: true });
  window.addEventListener("keydown", onSpace);
  return overlay;
}

const overlayEl = setupAudioGate();

async function boot() {
  await Promise.all([engine.init(), tracker.init()]);

  const tick = (now: number) => {
    const dt = Math.min((now - lastTime) / 1000, 0.1);
    lastTime = now;

    tracker.update(state, dt);
    audio.update(state, dt);
    engine.update(state, dt);

    rafId = requestAnimationFrame(tick);
  };

  rafId = requestAnimationFrame(tick);
}

void boot();

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    cancelAnimationFrame(rafId);
    window.removeEventListener("keydown", onKeyDown);
    overlayEl.remove();
    tracker.dispose();
    audio.dispose();
    engine.dispose();
  });
}
