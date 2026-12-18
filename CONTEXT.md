# Phosonic Project Rules

## Stack

- Desktop runtime: Tauri v2 (Windows / WebView2), Rust backend, pnpm.
- Visuals: Three.js WebGPU (`three/webgpu`) + Three.js Shading Language (`three/tsl`).
- Audio: Tone.js (Web Audio API).
- Tracking: MediaPipe `@mediapipe/tasks-vision` (loaded from local `/public` assets).

## Strict Three.js / WebGPU Rules

- ALWAYS import renderer and node materials from `three/webgpu` (never `three` for WebGPURenderer or NodeMaterials).
- ALWAYS import shader nodes (`Fn`, `uniform`, `instancedArray`, `instanceIndex`, `vec3`, `float`, `uv`, `deltaTime`) from `three/tsl`.
- NEVER use legacy GLSL `ShaderMaterial` or `WebGLRenderer`.
- ALWAYS `await renderer.init()` before calling `renderer.compute()` or `renderer.render()`.
- Keep particle positions and velocities in GPU storage buffers (`instancedArray`) updated via compute shaders. Do not loop over particles on the CPU.

## Architecture Rules

- All real-time subsystems communicate through the mutable `PhosonicState` object in `src/core/state.ts`.
- Do not allocate new objects/arrays inside the `requestAnimationFrame` loop.
- Always implement `.dispose()` on new modules and wire cleanup into `import.meta.hot.dispose()` in `src/main.ts`.
- Keep tracking and audio behind `TrackingProvider` and `AudioProvider` interfaces so they can be swapped to Rust Tauri `Channel` streams later.
