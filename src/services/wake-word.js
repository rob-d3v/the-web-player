/**
 * Wake-word engine for ania-avatar-react — wake-core/1.0 on onnxruntime-web.
 *
 * Runs an `openwakeword_head_v1` bundle (frozen melspectrogram + embedding
 * front-ends, per-phrase head, optional verifier.onnx, Silero VAD) with the
 * same streaming decision as the Ania Player and the Android app (wake-core/1.0
 * spec). The old engine here ran ONE raw
 * ONNX on float audio — a head_v1 bundle never worked with it.
 *
 * `modelUrl` is a bundle reference: the bundle folder, its manifest.json, or
 * its head .onnx (the sibling manifest.json is read). Pass an array for OR
 * mode with several wake words ("ok niva" + "ok ania"). Front-ends and Silero
 * are looked up inside the bundle, then in `frontendBaseUrl`.
 *
 * `threshold` is now a SENSITIVITY knob (0..1, default 0.5 = the bundle's
 * calibrated operating point; higher = easier to trigger). The real
 * threshold, confirm frames, margin, VAD and cooldown come from the manifest.
 *
 * onnxruntime-web is an OPTIONAL peer dependency and is imported LAZILY. If it
 * is not installed, loadModel() rejects with a clear, swallow-able error and
 * the hook degrades gracefully (no wake word, rest of the app unaffected).
 */
import { WakeCoreListener, probeWakeBundle, WakeModelMissingError } from './wake-mic.js';

let ortPromise = null;
/** Lazy-load onnxruntime-web exactly once. Resolves to the ort module. */
const loadOrt = () => {
  if (ortPromise) return ortPromise;
  ortPromise = import('onnxruntime-web')
    .then((m) => m.default || m)
    .catch((err) => {
      ortPromise = null;
      throw new Error(
        'onnxruntime-web is not installed. Add it to enable wake-word detection: ' +
        'npm i onnxruntime-web. (' + (err && err.message ? err.message : err) + ')'
      );
    });
  return ortPromise;
};

export class WakeWordEngine {
  constructor() {
    this.listener = new WakeCoreListener();
    this.loadedKey = null;
    this.onDetect = null;
    this.onError = null;
    this.onScore = null;
    /** Optional path where the ort .wasm files are served from. */
    this.wasmPaths = undefined;
  }

  /**
   * Load a wake-word bundle (or several, OR mode).
   * @param {string|string[]} modelUrl bundle folder / manifest.json / head .onnx URL(s)
   * @param {{ wasmPaths?: string, frontendBaseUrl?: string, sensitivity?: number }} [options]
   */
  async loadModel(modelUrl, options = {}) {
    const ort = await loadOrt();
    if (options.wasmPaths !== undefined) this.wasmPaths = options.wasmPaths;
    if (this.wasmPaths !== undefined) ort.env.wasm.wasmPaths = this.wasmPaths;
    // single-thread WASM avoids the SAB / COOP-COEP requirement (same as Piper)
    try { ort.env.wasm.numThreads = 1; } catch (e) {}
    const bundles = Array.isArray(modelUrl) ? modelUrl : [modelUrl];
    const key = JSON.stringify([bundles, options.frontendBaseUrl || null]);
    if (this.loadedKey !== key) {
      this.loadedKey = null;
      await this.listener.load({
        ort,
        bundles,
        frontendBaseUrl: options.frontendBaseUrl,
        sensitivity: options.sensitivity,
      });
      this.loadedKey = key;
    } else if (options.sensitivity !== undefined) {
      this.listener.setSensitivity(options.sensitivity);
    }
    return this.listener.core;
  }

  isModelLoaded() {
    return this.loadedKey !== null;
  }

  isCurrentlyListening() {
    return this.listener.isListening();
  }

  /** Names of the loaded wake words (OR mode = several). */
  getWakeWords() {
    return this.listener.core ? this.listener.core.names : [];
  }

  /**
   * Start mic capture + inference loop.
   * @param {{ threshold?:number, deviceId?:string, onDetect:(ev)=>void, onError?:(e:Error)=>void, onScore?:(n:number)=>void }} config
   *   `threshold` = sensitivity 0..1 (0.5 = calibrated point).
   * @returns {Promise<boolean>}
   */
  async startListening(config = {}) {
    if (this.listener.isListening()) return true;
    if (!this.isModelLoaded()) {
      const err = new Error('Wake-word model not loaded. Call loadModel() first.');
      if (config.onError) config.onError(err);
      return false;
    }
    if (config.threshold !== undefined) this.listener.setSensitivity(config.threshold);
    this.onDetect = config.onDetect || null;
    this.onError = config.onError || null;
    this.onScore = config.onScore || null;
    return this.listener.start({
      deviceId: config.deviceId,
      onWake: (ev) => { if (this.onDetect) this.onDetect(ev); },
      onScore: (s) => { if (this.onScore) this.onScore(s); },
      onError: (e) => { if (this.onError) this.onError(e); },
    });
  }

  async stopListening() {
    this.listener.stop();
  }

  async dispose() {
    this.listener.dispose();
    this.listener = new WakeCoreListener();
    this.loadedKey = null;
  }
}

/** Module singleton, matching the Chrome ext's getWakeWordEngine(). */
let _instance = null;
export const getWakeWordEngine = () => {
  if (!_instance) _instance = new WakeWordEngine();
  return _instance;
};

/** True if onnxruntime-web can be imported in this environment. */
export const isWakeWordSupported = async () => {
  try { await loadOrt(); return true; } catch (e) { return false; }
};

export { probeWakeBundle, WakeModelMissingError };
