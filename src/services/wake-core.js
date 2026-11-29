/**
 * wake-core/1.0 — JS port of the wake-word streaming runtime.
 *
 * Reference: the Python wake-core runtime (`WakeCore`) and its spec, the same
 * decision the Ania Player and the Android app run. Parity is proven against
 * the reference golden streams by `examples/test-wake-core-parity.mjs`
 * (onnxruntime-node and onnxruntime-web).
 *
 * ONE module shared by the Ania website and `ania-avatar-react`
 * (`wake-word.js`). Keep the copies byte-identical.
 *
 * Rules that are not negotiable (spec §1):
 *   - the mel runs on EVERY 80 ms block, with 480 samples of the previous block
 *     as context — silence included. Skipping blocks glues separate words into
 *     one window (the old openWakeword.js defect);
 *   - gate, VAD and adaptive threshold decide WHETHER a score counts, never
 *     WHAT the model sees. No AGC (fixed gain from runtime_contract only);
 *   - a manifest without the new fields behaves like the old runtime
 *     (threshold, confirm_frames, cooldown and nothing else).
 *
 * Environment-agnostic: the caller injects `ort` (onnxruntime-web in the
 * browser, onnxruntime-node in tests). No DOM, no fetch here except through
 * the injected `fetchJson` / `createSession` hooks.
 */

export const ENGINE_VERSION = 'wake-core/1.0';

export const SR = 16000;
export const CHUNK = 1280; // 80 ms
export const MEL_CONTEXT = 480; // 3 hops of 160 from the previous block -> 8 mel frames per block
export const MEL_WINDOW = 76;
export const MEL_STEP = 8;
export const MEL_BINS = 32;
export const EMB_DIM = 96;
export const VAD_WIN = 512; // Silero v5 @ 16 kHz
export const VAD_CTX = 64;
export const BG_HISTORY = 125; // ~10 s of blocks for the background floor
export const BG_PERCENTILE = 20;
export const TONAL_LAG = 20; // the "background" excludes the last 1.6 s (the candidate phrase)
export const TONAL_SPAN = 25; // ... and looks 2 s before that
export const EPS_RMS = 1.0;

export const DEFAULT_RUNTIME = Object.freeze({
  input_dtype: 'int16',
  chunk_ms: 80,
  apply_agc: false,
  fixed_gain_db: 0.0,
  dc_removal: 'none',
  extra_margin: 0.0,
});

export const DEFAULT_DECISION = Object.freeze({
  peak_margin: 0.0,
  vad: { enabled: false, model: 'models/silero_vad.onnx', speech_prob_min: 0.5, hold_frames: 16, min_voiced_frames: 1 },
  energy_gate: {
    enabled: false, window_frames: 16, peak_min_rms: 120.0, peak_bg_k: 8.0,
    voiced_min_rms: 40.0, voiced_bg_k: 3.0, min_voiced_frames: 4,
  },
  adaptive: {
    enabled: false, bg_ref_dbfs: -50.0, bg_span_db: 20.0, bg_logit_boost: 0.0,
    steady_lo_db: 2.0, steady_hi_db: 5.0, tonal_min_dbfs: -60.0, tonal_logit_boost: 0.0,
    max_threshold: 0.99995,
  },
  on_verifier_reject: 'reset',
});

/** Recommended profile for new bundles (what W1's calibrate writes). */
export const ROBUST_PROFILE = Object.freeze({
  runtime_contract: { dc_removal: 'chunk_mean', apply_agc: false, fixed_gain_db: 0.0 },
  decision: {
    peak_margin: { max: 0.10, frac: 0.5 },
    vad: { enabled: true, speech_prob_min: 0.5, hold_frames: 16, min_voiced_frames: 3 },
    energy_gate: { enabled: false },
    adaptive: { enabled: true, bg_logit_boost: 1.0, tonal_logit_boost: 1.5 },
  },
});

// ── small math helpers (float64, same as the Python reference) ─────────────
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

export function deepMerge(base, over) {
  const out = JSON.parse(JSON.stringify(base));
  if (!isObj(over)) return out;
  for (const [k, v] of Object.entries(over)) {
    if (isObj(v) && isObj(out[k])) out[k] = deepMerge(out[k], v);
    else out[k] = isObj(v) || Array.isArray(v) ? JSON.parse(JSON.stringify(v)) : v;
  }
  return out;
}

export function logit(p) {
  const q = Math.min(Math.max(Number(p), 1e-7), 1 - 1e-7);
  return Math.log(q / (1 - q));
}

export function sigmoid(z) {
  return 1 / (1 + Math.exp(-z));
}

const clip01 = (v) => Math.min(Math.max(v, 0), 1);

/** Percentile with linear interpolation (numpy 'linear', Player `_percentile`). */
export function percentile(values, pct) {
  const v = Array.from(values, Number).sort((a, b) => a - b);
  if (!v.length) return 0;
  const k = (v.length - 1) * (pct / 100);
  const lo = Math.floor(k);
  const hi = Math.ceil(k);
  if (lo === hi) return v[lo];
  return v[lo] + (v[hi] - v[lo]) * (k - lo);
}

/** Population standard deviation (numpy.std, ddof=0). */
export function stdPop(values) {
  const n = values.length;
  if (!n) return 0;
  let m = 0;
  for (const x of values) m += x;
  m /= n;
  let s = 0;
  for (const x of values) s += (x - m) * (x - m);
  return Math.sqrt(s / n);
}

// ── manifest: two dialects, one contract (spec §9) ─────────────────────────
const basename = (p) => String(p).split(/[\\/]/).pop();
const firstDefined = (...xs) => xs.find((x) => x !== undefined && x !== null);

/**
 * Normalise a trainer manifest (`head_model`, `frontend`, `embedding_window`,
 * `model_name`) OR a Player/Android one (`head`, `frontEnds`, `headWindow`,
 * `phrase`) into one shape. Mirrors `load_manifest()`.
 */
export function normalizeManifest(raw) {
  if (!isObj(raw)) throw new Error('wake-core: manifest is not an object');
  const head = raw.head_model || raw.head;
  if (!head) throw new Error('wake-core: manifest without head_model/head');
  const fe = raw.frontend || raw.frontEnds || {};
  const name = raw.model_name || raw.phrase || basename(head).replace(/\.onnx$/i, '').replace('_head', '');
  const m = { ...raw };
  Object.assign(m, {
    model_name: name,
    wake_word: raw.wake_word || raw.phrase || name,
    head_model: head,
    frontend: {
      melspectrogram: fe.melspectrogram || 'models/melspectrogram.onnx',
      embedding: fe.embedding || 'models/embedding_model.onnx',
    },
    embedding_window: parseInt(firstDefined(raw.embedding_window, raw.headWindow) || 16, 10),
    frame_ms: parseInt(firstDefined(raw.frame_ms, raw.frameMs) || 80, 10),
    sample_rate: parseInt(firstDefined(raw.sample_rate, raw.sampleRate) || SR, 10),
    threshold: Number(firstDefined(raw.threshold, 0.5)),
    confirm_frames: parseInt(firstDefined(raw.confirm_frames, raw.confirmFrames, 1), 10),
    cooldown_ms: parseInt(firstDefined(raw.cooldown_ms, raw.cooldownMs, 3000), 10),
  });
  m.runtime_contract = deepMerge(DEFAULT_RUNTIME, raw.runtime_contract);
  m.decision = deepMerge(DEFAULT_DECISION, raw.decision);
  if (m.sample_rate !== SR || m.frame_ms !== 80) {
    throw new Error(`${name}: wake-core requires 16 kHz / 80 ms`);
  }
  return m;
}

/** Apply golden/test overrides on top of a normalised manifest (WakeCore(overrides=...)). */
export function applyOverrides(man, overrides) {
  if (!overrides) return man;
  const m = { ...man };
  m.runtime_contract = deepMerge(m.runtime_contract, overrides.runtime_contract);
  m.decision = deepMerge(m.decision, overrides.decision);
  for (const k of ['threshold', 'confirm_frames', 'cooldown_ms']) {
    if (k in overrides) m[k] = overrides[k];
  }
  return m;
}

// ── tensors / sessions ──────────────────────────────────────────────────────
async function runFirst(ort, sess, input, dims) {
  const out = await sess.run({ [sess.inputNames[0]]: new ort.Tensor('float32', input, dims) });
  return out[sess.outputNames[0]].data;
}

// ── VAD: Silero v5 (MIT) ────────────────────────────────────────────────────
/**
 * Silero VAD v5 streaming: windows of 512 samples with 64 of context, state
 * (2,1,128). Block probability = max of the windows that ended inside it.
 */
export class SileroVAD {
  constructor(ort, session) {
    this.ort = ort;
    this.sess = session;
    this.reset();
  }

  reset() {
    this.state = new Float32Array(2 * 1 * 128);
    this.ctx = new Float32Array(VAD_CTX);
    this.buf = new Float32Array(0);
    this.last = 0;
  }

  async push(xFloat) {
    const ort = this.ort;
    const merged = new Float32Array(this.buf.length + xFloat.length);
    merged.set(this.buf, 0);
    merged.set(xFloat, this.buf.length);
    let off = 0;
    const probs = [];
    while (merged.length - off >= VAD_WIN) {
      const inp = new Float32Array(VAD_CTX + VAD_WIN);
      inp.set(this.ctx, 0);
      inp.set(merged.subarray(off, off + VAD_WIN), VAD_CTX);
      // eslint-disable-next-line no-await-in-loop
      const out = await this.sess.run({
        input: new ort.Tensor('float32', inp, [1, VAD_CTX + VAD_WIN]),
        state: new ort.Tensor('float32', this.state, [2, 1, 128]),
        sr: new ort.Tensor('int64', BigInt64Array.from([BigInt(SR)]), []),
      });
      const [probName, stateName] = this.sess.outputNames;
      this.state = Float32Array.from(out[stateName].data);
      this.ctx = inp.slice(inp.length - VAD_CTX);
      off += VAD_WIN;
      probs.push(Number(out[probName].data[0]));
    }
    this.buf = merged.slice(off);
    if (probs.length) this.last = Math.max(...probs);
    return this.last;
  }
}

/** Level statistics from the history (the last item is the current block). */
export function makeFeatures(index, rmsHist, lvlHist, vadHist, vadP, emb) {
  const rms = rmsHist[rmsHist.length - 1];
  const bg = Math.max(percentile(rmsHist.slice(-BG_HISTORY), BG_PERCENTILE), EPS_RMS);
  const n = lvlHist.length;
  const tw = n > TONAL_LAG ? lvlHist.slice(Math.max(0, n - (TONAL_LAG + TONAL_SPAN)), n - TONAL_LAG) : [];
  const steady = tw.length >= 2 ? stdPop(tw) : 99.0;
  return {
    index,
    rms,
    level_db: lvlHist[n - 1],
    bg_rms: bg,
    bg_db: 20 * Math.log10(bg / 32768),
    steady_db: steady,
    vad_prob: vadP,
    emb, // array of Float32Array(96), newest last, or null during warm-up
    rms_hist: rmsHist,
    vad_hist: vadHist,
  };
}

/**
 * mel(480 context) -> embedding(76/8) + level + Silero, one block at a time.
 * Shared by every wake word with the SAME front-ends and the SAME audio
 * processing (dc_removal, gain, agc).
 */
export class StreamFrontend {
  constructor(ort, { mel, emb, vad = null }, runtime, embKeep = 32) {
    this.ort = ort;
    this.mel = mel;
    this.embS = emb;
    this.rt = { ...runtime };
    this.gain = 10 ** (Number(this.rt.fixed_gain_db || 0) / 20);
    this.vad = vad ? new SileroVAD(ort, vad) : null;
    this.embKeep = Math.max(16, embKeep | 0);
    this.reset();
  }

  reset() {
    this.k = 0;
    this.ctx = new Float32Array(MEL_CONTEXT);
    this.melRing = new Float32Array(0); // frames * 32
    this.embRing = [];
    this.rmsHist = [];
    this.lvlHist = [];
    this.vadHist = [];
    this.agcGain = 1.0;
    if (this.vad) this.vad.reset();
  }

  /**
   * One block of exactly 1280 samples in int16 SCALE (Int16Array, or a float
   * array already multiplied by 32767 — never float in [-1,1]).
   */
  async push(chunk) {
    if (!chunk || chunk.length !== CHUNK) {
      throw new Error(`wake-core: block of ${chunk ? chunk.length : 0} samples; the contract is ${CHUNK}`);
    }
    const x = new Float64Array(CHUNK);
    for (let i = 0; i < CHUNK; i += 1) x[i] = chunk[i];
    if (this.rt.dc_removal === 'chunk_mean') {
      let mean = 0;
      for (let i = 0; i < CHUNK; i += 1) mean += x[i];
      mean /= CHUNK;
      for (let i = 0; i < CHUNK; i += 1) x[i] -= mean;
    }
    let ss = 0;
    for (let i = 0; i < CHUNK; i += 1) ss += x[i] * x[i];
    const rms = Math.sqrt(ss / CHUNK);
    let g = this.gain;
    if (this.rt.apply_agc) {
      // Legacy AGC (Android/Player packs only): target 1500, [1/8, 8], smoothing 0.9.
      const tgt = Math.min(Math.max(1500 / (rms + 1e-9), 1 / 8), 8);
      this.agcGain = 0.9 * this.agcGain + 0.1 * tgt;
      g *= this.agcGain;
    }
    const y = new Float32Array(CHUNK);
    for (let i = 0; i < CHUNK; i += 1) {
      const v = x[i] * g;
      y[i] = v > 32767 ? 32767 : v < -32768 ? -32768 : v; // NOT rounded to int16
    }

    const melIn = new Float32Array(MEL_CONTEXT + CHUNK);
    melIn.set(this.ctx, 0);
    melIn.set(y, MEL_CONTEXT);
    this.ctx = y.slice(CHUNK - MEL_CONTEXT);
    const specRaw = await runFirst(this.ort, this.mel, melIn, [1, melIn.length]);
    const spec = new Float32Array(specRaw.length);
    for (let i = 0; i < spec.length; i += 1) spec[i] = specRaw[i] / 10 + 2;
    const keepFrames = MEL_WINDOW + 2 * MEL_STEP;
    const ring = new Float32Array(this.melRing.length + spec.length);
    ring.set(this.melRing, 0);
    ring.set(spec, this.melRing.length);
    const frames = ring.length / MEL_BINS;
    this.melRing = frames > keepFrames ? ring.slice((frames - keepFrames) * MEL_BINS) : ring;
    if (this.melRing.length / MEL_BINS >= MEL_WINDOW) {
      const w = this.melRing.slice(this.melRing.length - MEL_WINDOW * MEL_BINS);
      const e = await runFirst(this.ort, this.embS, w, [1, MEL_WINDOW, MEL_BINS, 1]);
      this.embRing.push(Float32Array.from(e.subarray(e.length - EMB_DIM)));
      if (this.embRing.length > this.embKeep) this.embRing.splice(0, this.embRing.length - this.embKeep);
    }

    let vadP = null;
    if (this.vad) {
      const yv = new Float32Array(CHUNK);
      for (let i = 0; i < CHUNK; i += 1) yv[i] = y[i] / 32768;
      vadP = await this.vad.push(yv);
    }

    const lvl = 20 * Math.log10(Math.max(rms, EPS_RMS) / 32768);
    this.rmsHist.push(rms);
    this.lvlHist.push(lvl);
    this.vadHist.push(vadP != null ? vadP : 0);
    const keep = Math.max(BG_HISTORY, TONAL_LAG + TONAL_SPAN);
    if (this.rmsHist.length > keep) {
      const cut = this.rmsHist.length - keep;
      this.rmsHist.splice(0, cut);
      this.lvlHist.splice(0, cut);
      this.vadHist.splice(0, cut);
    }
    const f = makeFeatures(this.k, this.rmsHist, this.lvlHist, this.vadHist, vadP,
      this.embRing.length >= 16 ? this.embRing : null);
    this.k += 1;
    return f;
  }
}

function stackWindow(emb, window) {
  const rows = emb.slice(-window);
  const out = new Float32Array(rows.length * EMB_DIM);
  rows.forEach((r, i) => out.set(r, i * EMB_DIM));
  return { data: out, n: rows.length };
}

// ── verifiers (2nd stage) ───────────────────────────────────────────────────
/** `verifier.onnx`: input (1, window, 96) -> probability (1, 1). */
export class OnnxVerifier {
  constructor(ort, session, threshold, window = 24) {
    this.ort = ort;
    this.sess = session;
    this.threshold = Number(threshold);
    this.window = window | 0;
  }

  async score(emb) {
    const { data, n } = stackWindow(emb, this.window);
    const out = await runFirst(this.ort, this.sess, data, [1, n, EMB_DIM]);
    return Number(out[0]);
  }
}

/** Personal verifier: logistic regression on the flattened window ({mean, scale, w, b, threshold, window}). */
export class EnrollmentVerifier {
  constructor(d, threshold) {
    this.window = d.window | 0;
    this.mean = d.mean;
    this.scale = d.scale;
    this.w = d.w;
    this.b = Number(d.b);
    this.threshold = Number(threshold != null ? threshold : d.threshold);
  }

  async score(emb) {
    const { data } = stackWindow(emb, this.window);
    let z = this.b;
    for (let i = 0; i < data.length; i += 1) z += ((data[i] - this.mean[i]) / this.scale[i]) * this.w[i];
    return sigmoid(z);
  }
}

// ── decision per wake word (spec §7) ────────────────────────────────────────
/**
 * Head score + gates + adaptive threshold + confirmation + peak margin.
 * Returns a CANDIDATE; WakeCore fires (verifier, OR arbitration, refractory).
 * `head` is an ort session or any object with `async score(embRows)`.
 */
export class WakeDecider {
  constructor(ort, man, head, { verifier = null, enrollment = null, thresholdShift = 0 } = {}) {
    this.ort = ort;
    this.man = man;
    this.name = man.model_name;
    this.head = head;
    this.win = man.embedding_window | 0;
    this.baseThr = Number(man.threshold);
    this.setThresholdShift(thresholdShift);
    this.cf = Math.max(1, man.confirm_frames | 0);
    this.cooldownFrames = Math.round((man.cooldown_ms | 0) / 80);
    this.d = man.decision;
    this.verifier = verifier;
    this.enrollment = enrollment;
    this.reset();
  }

  /** Sensitivity shift (host knob): moves the operating point in logit space. 0 = manifest point. */
  setThresholdShift(shift) {
    this.thr = shift ? sigmoid(logit(this.baseThr) + shift) : this.baseThr;
  }

  reset() {
    this.run = 0;
    this.peak = 0;
  }

  async headScore(emb) {
    if (!emb || emb.length < this.win) return null;
    if (typeof this.head.score === 'function') return this.head.score(emb.slice(-this.win));
    const { data } = stackWindow(emb, this.win);
    const out = await runFirst(this.ort, this.head, data, [1, this.win, EMB_DIM]);
    return Number(out[0]);
  }

  thresholdEff(f) {
    const a = this.d.adaptive;
    if (!a || !a.enabled) return this.thr;
    let boost = 0;
    if (a.bg_logit_boost) {
      boost += a.bg_logit_boost * clip01((f.bg_db - a.bg_ref_dbfs) / a.bg_span_db);
    }
    if (a.tonal_logit_boost) {
      const lo = a.steady_lo_db;
      const hi = a.steady_hi_db;
      const steady = clip01((hi - f.steady_db) / (hi - lo));
      const loud = clip01((f.bg_db - a.tonal_min_dbfs) / 10);
      boost += a.tonal_logit_boost * steady * loud;
    }
    return Math.min(sigmoid(logit(this.thr) + boost), Number(a.max_threshold != null ? a.max_threshold : 0.99995));
  }

  gate(f) {
    const v = this.d.vad;
    if (v && v.enabled) {
      if (f.vad_prob == null) throw new Error('decision.vad enabled and the front-end has no VAD');
      const h = v.hold_frames | 0;
      const min = Number(v.speech_prob_min);
      let voiced = 0;
      for (const p of f.vad_hist.slice(-h)) if (p >= min) voiced += 1;
      if (voiced < Math.max(1, v.min_voiced_frames | 0)) return false;
    }
    const e = this.d.energy_gate;
    if (e && e.enabled) {
      const w = f.rms_hist.slice(-(e.window_frames | 0));
      const peak = w.length ? Math.max(...w) : 0;
      const vthr = Math.max(Number(e.voiced_min_rms), f.bg_rms * Number(e.voiced_bg_k));
      let voiced = 0;
      for (const r of w) if (r > vthr) voiced += 1;
      if (!(peak >= Math.max(Number(e.peak_min_rms), f.bg_rms * Number(e.peak_bg_k))
        && voiced >= (e.min_voiced_frames | 0))) return false;
    }
    return true;
  }

  margin(thrEff) {
    const pm = this.d.peak_margin;
    if (isObj(pm)) {
      return Math.min(Number(pm.max != null ? pm.max : 0.10), (1 - thrEff) * Number(pm.frac != null ? pm.frac : 0.5));
    }
    return Number(pm || 0);
  }

  /** Advance the state machine with an already computed score. */
  stepScore(score, f, muted) {
    const r = { score, thr: this.thr, thr_eff: this.thr, gate: false, run: 0, cand: false };
    if (score == null) {
      this.reset();
      return r;
    }
    const te = this.thresholdEff(f);
    const g = this.gate(f);
    r.thr_eff = te;
    r.gate = g;
    if (muted) {
      this.reset();
      return r;
    }
    if (score >= te && g) {
      this.run += 1;
      this.peak = Math.max(this.peak, score);
      if (this.run >= this.cf && this.peak >= te + this.margin(te)) r.cand = true;
    } else {
      this.reset();
    }
    r.run = this.run;
    r.peak = this.peak;
    return r;
  }

  async verify(emb) {
    const info = {};
    if (this.verifier) {
      const v = await this.verifier.score(emb);
      info.verifier = v;
      if (v < this.verifier.threshold) return [false, info];
    }
    if (this.enrollment) {
      const e = await this.enrollment.score(emb);
      info.enrollment = e;
      if (e < this.enrollment.threshold) return [false, info];
    }
    return [true, info];
  }
}

// ── bundle loading ──────────────────────────────────────────────────────────
const trimSlash = (s) => String(s || '').replace(/[\\/]+$/, '');

/**
 * Candidate locations for a bundle file (mirrors `resolve_file`): `<rel>` in the
 * bundle, then `models/<name>`, `<name>`, then each extra dir (shared
 * front-ends / VAD), as `<dir>/<name>` and `<dir>/models/<name>`.
 */
export function fileCandidates(base, rel, extraDirs = []) {
  const name = basename(rel);
  if (/^(https?:|blob:|data:|\/)/i.test(rel)) return [rel]; // absolute URL or site-absolute path
  const b = trimSlash(base);
  const out = [`${b}/${rel}`, `${b}/models/${name}`, `${b}/${name}`];
  for (const d of extraDirs) {
    if (!d) continue;
    out.push(`${trimSlash(d)}/${name}`, `${trimSlash(d)}/models/${name}`);
  }
  return [...new Set(out)];
}

/**
 * Session loader with a per-URL cache; tries each candidate until one loads.
 * `create(url)` defaults to `ort.InferenceSession.create(url, sessionOptions)`.
 */
export function makeSessionLoader(ort, { create, sessionOptions } = {}) {
  const cache = new Map();
  const make = create || ((url) => ort.InferenceSession.create(url, sessionOptions || {}));
  return async function load(candidates, what) {
    const errors = [];
    for (const url of candidates) {
      if (cache.has(url)) return { url, session: await cache.get(url) };
      const p = Promise.resolve().then(() => make(url));
      cache.set(url, p);
      try {
        // eslint-disable-next-line no-await-in-loop
        const session = await p;
        return { url, session };
      } catch (e) {
        cache.delete(url);
        errors.push(`${url}: ${e && e.message ? e.message : e}`);
      }
    }
    throw new Error(`wake-core: could not load ${what} (tried ${errors.join(' | ')})`);
  };
}

/**
 * One or many wake words in OR mode over shared front-ends.
 *
 *     const core = await WakeCore.create(ort, [{ manifest, baseUrl }], { extraDirs: ['/models/wakeword'] });
 *     for (const block of blocksOf1280Int16) {
 *       const { event } = await core.process(block);   // null or { wake, frame, ... }
 *     }
 */
export class WakeCore {
  /**
   * @param ort  onnxruntime module (web or node)
   * @param bundles [{ manifest: rawManifestObject, baseUrl: string }]
   * @param opts { overrides, extraDirs, useVerifier=true, enrollment: {name: json},
   *               globalRefractoryMs, sensitivity (0..1, 0.5 = manifest point),
   *               loadSession (from makeSessionLoader), sessionOptions,
   *               optionalVerifier=false (true: a verifier that fails to load is skipped with a warning) }
   */
  static async create(ort, bundles, opts = {}) {
    const load = opts.loadSession || makeSessionLoader(ort, { sessionOptions: opts.sessionOptions });
    const extra = opts.extraDirs || [];
    const shift = sensitivityToShift(opts.sensitivity);
    const groups = new Map();
    const deciders = [];
    const decGroup = [];
    for (const b of bundles) {
      let man = normalizeManifest(b.manifest);
      man = applyOverrides(man, opts.overrides);
      const base = b.baseUrl || '.';
      const mel = await load(fileCandidates(base, man.frontend.melspectrogram, extra), 'melspectrogram');
      const emb = await load(fileCandidates(base, man.frontend.embedding, extra), 'embedding');
      const rt = man.runtime_contract;
      const vadOn = !!(man.decision.vad && man.decision.vad.enabled);
      const vad = vadOn ? await load(fileCandidates(base, man.decision.vad.model, extra), 'silero_vad') : null;
      let ver = null;
      const vm = man.verifier;
      if (opts.useVerifier !== false && vm && vm.file) {
        try {
          const vs = await load(fileCandidates(base, vm.file, []), 'verifier');
          ver = new OnnxVerifier(ort, vs.session, vm.threshold, vm.window || 24);
        } catch (e) {
          // A bundle that names a verifier must ship it. Only a host that opts in
          // (a live test of a head-only marketplace download) may run without it.
          if (!opts.optionalVerifier) throw e;
          (opts.logger || console).warn(`[wake-core] ${man.model_name}: verifier unavailable, running without it`, e);
        }
      }
      let enr = null;
      if (opts.enrollment && opts.enrollment[man.model_name]) {
        enr = new EnrollmentVerifier(opts.enrollment[man.model_name]);
      }
      const key = JSON.stringify([mel.url, emb.url, rt.dc_removal, Number(rt.fixed_gain_db || 0),
        !!rt.apply_agc, vad ? vad.url : null]);
      const need = Math.max(man.embedding_window | 0, ver ? ver.window : 0, enr ? enr.window : 0);
      if (!groups.has(key)) {
        groups.set(key, new StreamFrontend(ort, { mel: mel.session, emb: emb.session, vad: vad ? vad.session : null },
          rt, Math.max(32, need)));
      } else {
        const fe = groups.get(key);
        fe.embKeep = Math.max(fe.embKeep, need);
      }
      const head = await load(fileCandidates(base, man.head_model, []), `head of ${man.model_name}`);
      deciders.push(new WakeDecider(ort, man, head.session, { verifier: ver, enrollment: enr, thresholdShift: shift }));
      decGroup.push(key);
    }
    return new WakeCore(groups, deciders, decGroup, opts.globalRefractoryMs);
  }

  constructor(groups, deciders, decGroup, globalRefractoryMs = null) {
    this.groups = groups; // Map key -> StreamFrontend
    this.deciders = deciders;
    this.decGroup = decGroup;
    this.refractory = globalRefractoryMs != null ? Math.round(globalRefractoryMs / 80) : null;
    this.reset();
  }

  /** 0..1, 0.5 = each bundle's calibrated operating point. */
  setSensitivity(sensitivity) {
    const shift = sensitivityToShift(sensitivity);
    for (const d of this.deciders) d.setThresholdShift(shift);
  }

  get names() {
    return this.deciders.map((d) => d.name);
  }

  reset() {
    for (const fe of this.groups.values()) fe.reset();
    for (const d of this.deciders) d.reset();
    this.mute = 0;
    this.k = 0;
  }

  /** One 1280-sample block in int16 scale. Strictly sequential: await each call. */
  async process(chunk) {
    const feats = new Map();
    for (const [key, fe] of this.groups) feats.set(key, await fe.push(chunk));
    const scores = [];
    for (let i = 0; i < this.deciders.length; i += 1) {
      scores.push(await this.deciders[i].headScore(feats.get(this.decGroup[i]).emb));
    }
    return this.decide(feats, scores);
  }

  /** Decision of one block from features and scores ALREADY computed (spec §8). */
  async decide(feats, scores) {
    const muted = this.mute > 0;
    const per = [];
    const cands = [];
    for (let i = 0; i < this.deciders.length; i += 1) {
      const d = this.deciders[i];
      const f = feats.get(this.decGroup[i]);
      const r = d.stepScore(scores[i], f, muted);
      r.wake = d.name;
      if (r.cand) {
        // eslint-disable-next-line no-await-in-loop
        const [ok, info] = await d.verify(f.emb);
        Object.assign(r, info);
        r.verified = ok;
        if (ok) cands.push({ m: logit(r.peak) - logit(r.thr_eff), d, r });
        else if ((d.d.on_verifier_reject || 'reset') === 'reset') d.reset();
      }
      per.push(r);
    }
    let event = null;
    if (cands.length) {
      cands.sort((a, b) => b.m - a.m); // stable: ties keep bundle order
      const { d, r } = cands[0];
      r.fired = true;
      event = {
        wake: d.name, frame: this.k, t_s: Math.round(((this.k + 1) * CHUNK / SR) * 1000) / 1000,
        score: r.score, peak: r.peak, thr_eff: r.thr_eff,
      };
      for (const k of ['verifier', 'enrollment']) if (k in r) event[k] = r[k];
      this.mute = this.refractory != null ? this.refractory : d.cooldownFrames;
      for (const dd of this.deciders) dd.reset();
    } else if (this.mute > 0) {
      this.mute -= 1;
    }
    const f0 = feats.values().next().value;
    const out = { frame: this.k, per_wake: per, event, features: f0 };
    this.k += 1;
    return out;
  }
}

/** Sensitivity knob 0..1 (0.5 = the manifest's calibrated point) -> logit shift of the threshold. */
export function sensitivityToShift(sensitivity) {
  if (sensitivity == null || !Number.isFinite(Number(sensitivity))) return 0;
  const s = Math.min(Math.max(Number(sensitivity), 0), 1);
  return (0.5 - s) * 4; // s=1 -> -2 logits (easier), s=0 -> +2 logits (stricter)
}

/** float in [-1,1] -> int16 SCALE, kept as float (spec §12.3: v*32767, not rounded). */
export function floatToInt16Scale(src, dst = new Float32Array(src.length)) {
  for (let i = 0; i < src.length; i += 1) {
    const v = src[i];
    dst[i] = (v > 1 ? 1 : v < -1 ? -1 : v) * 32767;
  }
  return dst;
}

/** Trace row in the golden_stream.json format (for parity tests / diagnostics). */
export function traceRow(o) {
  const f = o.features;
  return {
    rms: f.rms,
    bg_db: f.bg_db,
    steady_db: Math.min(f.steady_db, 99),
    vad: f.vad_prob == null ? null : f.vad_prob,
    wakes: o.per_wake.map((r) => ({
      s: r.score == null ? null : r.score, te: r.thr_eff, g: r.gate ? 1 : 0, run: r.run, fire: r.fired ? 1 : 0,
    })),
  };
}
