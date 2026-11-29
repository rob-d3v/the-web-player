/**
 * wake-mic — browser capture + bundle loading for wake-core (always-on wake word).
 *
 * Shared by the Ania website and ania-avatar-react; keep the copies
 * byte-identical. Engine: ./wake-core.js (wake-core/1.0 spec).
 *
 * Capture contract (spec §2):
 *   - getUserMedia with echoCancellation / noiseSuppression / autoGainControl
 *     all FALSE: the model must hear the same audio it was trained on;
 *   - AudioWorklet capture (ScriptProcessor only as a fallback), 16 kHz mono;
 *     when the browser refuses a 16 kHz context the capture is resampled here;
 *   - every 80 ms block goes through the engine, in order. The queue does not
 *     drop blocks while the engine is busy. Only a pathological stall (default
 *     > 30 s of backlog, e.g. a frozen background tab) clears the backlog AND
 *     resets the engine, so stale audio never glues onto fresh audio.
 *   - nothing is ever played: the graph ends in a zero-gain node.
 */
import {
  WakeCore, CHUNK, SR, floatToInt16Scale, makeSessionLoader,
} from './wake-core.js';

export class WakeModelMissingError extends Error {
  constructor(url, why) {
    super(`wake word bundle not found at ${url}${why ? ` (${why})` : ''}`);
    this.name = 'WakeModelMissingError';
    this.code = 'WAKE_MODEL_MISSING';
    this.url = url;
  }
}

const dirOf = (u) => String(u).replace(/[?#].*$/, '').replace(/\/[^/]*$/, '');

/**
 * Resolve a bundle reference to { manifestUrl, baseUrl }:
 *   ".../manifest.json" (any .json)  -> that manifest, its folder as base
 *   ".../x_head.onnx" (any .onnx)    -> sibling manifest.json
 *   anything else                    -> a bundle folder: <url>/manifest.json
 */
export function bundleRef(url) {
  const clean = String(url).replace(/[?#].*$/, '');
  if (/\.json$/i.test(clean)) return { manifestUrl: url, baseUrl: dirOf(url) };
  if (/\.onnx$/i.test(clean)) return { manifestUrl: `${dirOf(url)}/manifest.json`, baseUrl: dirOf(url) };
  const base = clean.replace(/\/+$/, '');
  return { manifestUrl: `${base}/manifest.json`, baseUrl: base };
}

/**
 * Fetch a bundle manifest. Throws WakeModelMissingError when it is absent —
 * including an SPA fallback that answers 200 with index.html.
 */
export async function loadBundleManifest(url, { fetchImpl } = {}) {
  const { manifestUrl, baseUrl } = bundleRef(url);
  const f = fetchImpl || (typeof fetch === 'function' ? fetch.bind(globalThis) : null);
  if (!f) throw new Error('wake-mic: no fetch available');
  let res;
  try {
    res = await f(manifestUrl, { cache: 'no-cache' });
  } catch (e) {
    throw new WakeModelMissingError(manifestUrl, e && e.message);
  }
  if (!res.ok) throw new WakeModelMissingError(manifestUrl, `HTTP ${res.status}`);
  const text = await res.text();
  let manifest;
  try {
    manifest = JSON.parse(text.replace(/^﻿/, ''));
  } catch (e) {
    throw new WakeModelMissingError(manifestUrl, 'not JSON');
  }
  if (!manifest || !(manifest.head || manifest.head_model)) {
    // A single raw .onnx (the old ania-avatar-react format) has no head manifest.
    throw new WakeModelMissingError(manifestUrl, 'not an openwakeword_head_v1 bundle manifest');
  }
  return { manifest, baseUrl };
}

/** True when a usable bundle manifest is served at `url` (never throws). */
export async function probeWakeBundle(url, opts) {
  try {
    await loadBundleManifest(url, opts);
    return true;
  } catch (e) {
    return false;
  }
}

/** Stateful linear resampler (only used when the browser will not give us 16 kHz). */
export class StreamResampler {
  constructor(srcRate, dstRate = SR) {
    this.step = srcRate / dstRate;
    this.pos = 0; // position of the next output sample, relative to `prev` index 0
    this.prev = 0;
  }

  push(x) {
    if (this.step === 1) return x;
    const out = [];
    // virtual signal = [prev, ...x]; pos is measured on it
    let { pos } = this;
    const n = x.length;
    while (pos < n) {
      const i0 = Math.floor(pos);
      const frac = pos - i0;
      const a = i0 === 0 ? this.prev : x[i0 - 1];
      const b = x[i0];
      out.push(a + (b - a) * frac);
      pos += this.step;
    }
    this.pos = pos - n;
    this.prev = n ? x[n - 1] : this.prev;
    return Float32Array.from(out);
  }
}

// The worklet only copies the mic samples out (in 1024-sample batches).
const WORKLET_SRC = `
class WakeCoreCapture extends AudioWorkletProcessor {
  constructor() { super(); this.buf = new Float32Array(1024); this.n = 0; }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) {
      for (let i = 0; i < ch.length; i += 1) {
        this.buf[this.n++] = ch[i];
        if (this.n === this.buf.length) { this.port.postMessage(this.buf); this.buf = new Float32Array(1024); this.n = 0; }
      }
    }
    return true;
  }
}
registerProcessor('wake-core-capture', WakeCoreCapture);
`;

/**
 * Always-on listener over WakeCore.
 *
 *   const l = new WakeCoreListener();
 *   await l.load({ ort, bundles: ['/models/wakeword/ok_ania'], frontendBaseUrl: '/models/wakeword' });
 *   await l.start({ onWake: (ev) => ..., onScore: (s, perWake) => ..., onError });
 */
export class WakeCoreListener {
  constructor() {
    this.core = null;
    this.ort = null;
    this.listening = false;
    this.queue = [];
    this.pumping = false;
    this.maxBacklogBlocks = 375; // 30 s
    this.stats = { blocks: 0, backlogMax: 0, overruns: 0, captureRate: null, worklet: null };
    this._pending = new Float32Array(0);
    this._gen = 0;
  }

  /**
   * @param {object} o
   * @param o.ort              onnxruntime-web module
   * @param o.bundles          bundle refs (folder, manifest.json or head .onnx URL), or
   *                           already-loaded [{ manifest, baseUrl }]
   * @param o.frontendBaseUrl  shared front-ends / Silero folder (e.g. '/models/wakeword')
   * @param o.sensitivity      0..1 (0.5 = calibrated point)
   * @param o.coreOptions      extra WakeCore.create options (overrides, globalRefractoryMs, ...)
   */
  async load({ ort, bundles, frontendBaseUrl, sensitivity, coreOptions = {}, fetchImpl } = {}) {
    if (!ort) throw new Error('wake-mic: onnxruntime-web module required');
    const list = (Array.isArray(bundles) ? bundles : [bundles]).filter(Boolean);
    if (!list.length) throw new Error('wake-mic: no wake word bundle given');
    const loaded = [];
    for (const b of list) {
      // eslint-disable-next-line no-await-in-loop
      loaded.push(typeof b === 'string' ? await loadBundleManifest(b, { fetchImpl }) : b);
    }
    this.ort = ort;
    this.bundles = loaded;
    this.core = await WakeCore.create(ort, loaded, {
      extraDirs: frontendBaseUrl ? [frontendBaseUrl] : [],
      sensitivity,
      loadSession: makeSessionLoader(ort, { sessionOptions: { executionProviders: ['wasm'], graphOptimizationLevel: 'all' } }),
      ...coreOptions,
    });
    return this.core;
  }

  setSensitivity(s) {
    if (this.core) this.core.setSensitivity(s);
  }

  isListening() {
    return this.listening;
  }

  async start({ deviceId, onWake, onScore, onError, onBlock } = {}) {
    if (this.listening) return true;
    if (!this.core) throw new Error('wake-mic: load() first');
    this.onWake = onWake;
    this.onScore = onScore;
    this.onError = onError;
    this.onBlock = onBlock;
    const gen = ++this._gen;
    try {
      const audio = {
        channelCount: 1,
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      };
      try {
        this.stream = await navigator.mediaDevices.getUserMedia({
          audio: deviceId ? { ...audio, deviceId: { exact: deviceId } } : audio,
        });
      } catch (e) {
        if (!deviceId || (e && e.name === 'NotAllowedError')) throw e;
        this.stream = await navigator.mediaDevices.getUserMedia({ audio });
      }
      if (gen !== this._gen) { this._stopTracks(); return false; }
      const Ctx = window.AudioContext || window.webkitAudioContext;
      try {
        this.ctx = new Ctx({ sampleRate: SR });
        this.source = this.ctx.createMediaStreamSource(this.stream);
      } catch (e) {
        // Firefox refuses to connect a mic to a context of another rate: resample here.
        try { if (this.ctx) this.ctx.close(); } catch (_) { /* noop */ }
        this.ctx = new Ctx();
        this.source = this.ctx.createMediaStreamSource(this.stream);
      }
      this.stats.captureRate = this.ctx.sampleRate;
      this.resampler = new StreamResampler(this.ctx.sampleRate, SR);
      this.sink = this.ctx.createGain();
      this.sink.gain.value = 0; // never audible
      this.sink.connect(this.ctx.destination);
      await this._connectCapture();
      this.core.reset();
      this.queue = [];
      this._pending = new Float32Array(0);
      this.listening = true;
      this._resumeWhenAllowed();
      return true;
    } catch (err) {
      this.stop();
      if (this.onError) this.onError(err);
      else throw err;
      return false;
    }
  }

  async _connectCapture() {
    const onSamples = (x) => this._onSamples(x);
    if (this.ctx.audioWorklet && typeof AudioWorkletNode !== 'undefined') {
      let url = null;
      try {
        url = URL.createObjectURL(new Blob([WORKLET_SRC], { type: 'application/javascript' }));
        await this.ctx.audioWorklet.addModule(url);
        this.node = new AudioWorkletNode(this.ctx, 'wake-core-capture', { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1 });
        this.node.port.onmessage = (ev) => onSamples(ev.data);
        this.source.connect(this.node);
        this.node.connect(this.sink);
        this.stats.worklet = true;
        return;
      } catch (e) {
        this.node = null;
      } finally {
        if (url) URL.revokeObjectURL(url);
      }
    }
    // Fallback: ScriptProcessor (deprecated, main thread).
    this.node = this.ctx.createScriptProcessor(2048, 1, 1);
    this.node.onaudioprocess = (ev) => onSamples(new Float32Array(ev.inputBuffer.getChannelData(0)));
    this.source.connect(this.node);
    this.node.connect(this.sink);
    this.stats.worklet = false;
  }

  /** Autoplay policy: a context created without a user gesture starts suspended. */
  _resumeWhenAllowed() {
    const ctx = this.ctx;
    if (!ctx || ctx.state !== 'suspended') return;
    ctx.resume().catch(() => {});
    const resume = () => {
      if (this.ctx === ctx && ctx.state === 'suspended') ctx.resume().catch(() => {});
      window.removeEventListener('pointerdown', resume, true);
      window.removeEventListener('keydown', resume, true);
    };
    window.addEventListener('pointerdown', resume, true);
    window.addEventListener('keydown', resume, true);
  }

  _onSamples(x) {
    if (!this.listening) return;
    const y = this.resampler.push(x);
    const merged = new Float32Array(this._pending.length + y.length);
    merged.set(this._pending, 0);
    merged.set(y, this._pending.length);
    let off = 0;
    while (merged.length - off >= CHUNK) {
      this.queue.push(floatToInt16Scale(merged.subarray(off, off + CHUNK)));
      off += CHUNK;
    }
    this._pending = merged.slice(off);
    if (this.queue.length > this.maxBacklogBlocks) {
      // Engine starved for > 30 s (frozen tab): restart clean instead of
      // scoring stale audio glued to fresh audio.
      this.stats.overruns += 1;
      this.queue = [];
      this.core.reset();
      return;
    }
    if (this.queue.length > this.stats.backlogMax) this.stats.backlogMax = this.queue.length;
    this._pump();
  }

  async _pump() {
    if (this.pumping) return;
    this.pumping = true;
    const gen = this._gen;
    try {
      while (this.queue.length && this.listening && gen === this._gen) {
        const block = this.queue.shift();
        // eslint-disable-next-line no-await-in-loop
        const o = await this.core.process(block);
        this.stats.blocks += 1;
        if (this.onBlock) this.onBlock(o);
        if (this.onScore) {
          let best = null;
          for (const r of o.per_wake) if (r.score != null && (best == null || r.score > best)) best = r.score;
          if (best != null) this.onScore(best, o.per_wake);
        }
        if (o.event && this.onWake) this.onWake(o.event);
      }
    } catch (err) {
      if (this.onError) this.onError(err);
    } finally {
      this.pumping = false;
    }
  }

  _stopTracks() {
    try { if (this.stream) this.stream.getTracks().forEach((t) => t.stop()); } catch (_) { /* noop */ }
    this.stream = null;
  }

  stop() {
    this.listening = false;
    this._gen += 1;
    try { if (this.node) { this.node.disconnect(); if (this.node.port) this.node.port.onmessage = null; } } catch (_) { /* noop */ }
    try { if (this.source) this.source.disconnect(); } catch (_) { /* noop */ }
    try { if (this.sink) this.sink.disconnect(); } catch (_) { /* noop */ }
    this._stopTracks();
    try { if (this.ctx) this.ctx.close(); } catch (_) { /* noop */ }
    this.node = null;
    this.source = null;
    this.sink = null;
    this.ctx = null;
    this.queue = [];
    if (this.core) this.core.reset();
  }

  dispose() {
    this.stop();
    this.core = null;
  }
}

export { WakeCore };
