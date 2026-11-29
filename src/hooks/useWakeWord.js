/**
 * useWakeWord — React hook around the WakeWordEngine (wake-core/1.0).
 *
 * Loads the openwakeword_head_v1 bundle at `modelUrl` (bundle folder,
 * manifest.json or head .onnx; an array = several wake words in OR mode),
 * opens the mic (browser AEC/NS/AGC off) and fires `onWake(event)` on every
 * detection. `threshold` is a sensitivity knob: 0.5 = the bundle's calibrated
 * operating point, higher = easier to trigger. Default OFF: nothing happens
 * until `enabled` is true and a `modelUrl` is provided. Degrades gracefully
 * when onnxruntime-web is absent or the bundle is missing.
 */

import { useRef, useState, useEffect, useCallback } from 'react';
import { WakeWordEngine } from '../services/wake-word.js';

export const useWakeWord = ({
  enabled = false,
  modelUrl = null,
  threshold = 0.5,
  wasmPaths = undefined,
  frontendBaseUrl = undefined,
  onWake,
  onError,
  onScore,
} = {}) => {
  const engineRef = useRef(null);
  const [isListening, setIsListening] = useState(false);
  const [isLoaded, setIsLoaded] = useState(false);
  const [score, setScore] = useState(0);
  const [error, setError] = useState(null);

  // Keep callbacks fresh without re-creating the engine.
  const onWakeRef = useRef(onWake);
  const onErrorRef = useRef(onError);
  const onScoreRef = useRef(onScore);
  useEffect(() => { onWakeRef.current = onWake; }, [onWake]);
  useEffect(() => { onErrorRef.current = onError; }, [onError]);
  useEffect(() => { onScoreRef.current = onScore; }, [onScore]);

  // modelUrl may be an array (OR mode): key it so a new array literal per render does not restart the mic.
  const modelKey = Array.isArray(modelUrl) ? modelUrl.join('|') : (modelUrl || '');
  const thresholdRef = useRef(threshold);
  thresholdRef.current = threshold;

  const getEngine = useCallback(() => {
    if (!engineRef.current) engineRef.current = new WakeWordEngine();
    return engineRef.current;
  }, []);

  const load = useCallback(async () => {
    if (!modelKey) return false;
    try {
      const engine = getEngine();
      // cached per bundle list: a no-op when the same bundles are already loaded
      await engine.loadModel(modelUrl, { wasmPaths, frontendBaseUrl, sensitivity: thresholdRef.current });
      setIsLoaded(true);
      setError(null);
      return true;
    } catch (err) {
      setError(err);
      setIsLoaded(false);
      if (onErrorRef.current) onErrorRef.current(err);
      return false;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [modelKey, wasmPaths, frontendBaseUrl, getEngine]);

  const start = useCallback(async () => {
    if (!modelKey) return false;
    const ok = await load();
    if (!ok) return false;
    const engine = getEngine();
    const started = await engine.startListening({
      threshold: thresholdRef.current,
      onDetect: (ev) => { if (onWakeRef.current) onWakeRef.current(ev); },
      onError: (err) => {
        setError(err);
        if (onErrorRef.current) onErrorRef.current(err);
      },
      onScore: (s) => {
        setScore(s);
        if (onScoreRef.current) onScoreRef.current(s);
      },
    });
    setIsListening(started);
    return started;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [modelKey, load, getEngine]);

  const stop = useCallback(async () => {
    if (engineRef.current) await engineRef.current.stopListening();
    setIsListening(false);
  }, []);

  // Auto start/stop on `enabled`.
  useEffect(() => {
    let cancelled = false;
    if (enabled && modelKey) {
      start().catch(() => {});
    } else {
      stop().catch(() => {});
    }
    return () => {
      cancelled = true;
      stop().catch(() => {});
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, modelKey, frontendBaseUrl]);

  // Sensitivity changes apply live, without reopening the mic.
  useEffect(() => {
    if (engineRef.current && engineRef.current.listener) engineRef.current.listener.setSensitivity(threshold);
  }, [threshold]);

  // Dispose on unmount.
  useEffect(() => () => {
    if (engineRef.current) engineRef.current.dispose().catch(() => {});
    engineRef.current = null;
  }, []);

  return { isListening, isLoaded, score, error, start, stop, load };
};
