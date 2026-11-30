import { jsx, jsxs } from 'react/jsx-runtime';
import { useRef, useState, useEffect, useCallback, useMemo, forwardRef, useImperativeHandle } from 'react';
import { createPortal } from 'react-dom';
import { Maximize2, Minimize2, X } from 'lucide-react';
import { THEMES, LOADING_PILL } from '../constants/themes.js';
import { useAmbientActions } from '../hooks/useAmbientActions.js';

// How long to wait for the host page's `<script src=".../aniaplayer.min.js">` to
// define `window.AniaPlayer` before declaring it absent. Generous: a cold cache
// on a slow phone can take several seconds. Finite: it either loads or it does
// not, and a widget that waits forever is a widget that never reports the fault.
const STAGE_MAX_VH_FLOOR = 12;
const STAGE_MAX_VH_CEIL = 80;

const PLAYER_WAIT_TICK_MS = 100;
const PLAYER_WAIT_TIMEOUT_MS = 15000;
import { createTranslator } from '../i18n/index.js';
import { decryptAniaFile, isPlainMarketAnia, inspectAvatarFrames } from '../utils/crypto.js';
import { resolveNativeFps, frameIntervalMs, normalizeFpsClamp, resolveSpeed } from '../utils/frame-rate.js';
import { getCachedAvatar, setCachedAvatar, deleteCachedAvatar } from '../utils/avatar-cache.js';
import {
  fetchLipSyncConfigById,
  fetchBestLipSyncConfig,
  computeContentHash,
  readEmbeddedLipSync,
  resolveLipSyncSettings,
  DEFAULT_LIP_SYNC_SERVER_URL
} from '../services/lip-sync-api.js';

// Deprecation notices fire from a render/effect path, so they have to be
// de-duplicated or they scroll the host's console on every frame.
const warnedOnce = new Set();
const warnDeprecated = (key, message) => {
  if (warnedOnce.has(key)) return;
  warnedOnce.add(key);
  console.warn(`[AniaAvatar] ${message}`);
};

// forwardRef: useAniaAvatarRef expects `ref.current.playerRef` — without the
// wrapper, React strips `ref` from function components and the hook's
// setTalking/triggerAction/cancelAction silently no-op on the plain player.
const AniaAvatarPlayer = forwardRef(({
  avatarUrl,
  avatarPassword,
  avatarData: externalAvatarData,
  avatar3D = null,
  authToken,
  position = "bottom-left",
  width = 300,
  height = 300,
  transparent = false,
  theme = "dark",
  // i18n: locale for built-in UI strings (loading text, control titles, errors).
  // Defaults to 'pt-BR' to preserve original wording; falls back to en for any
  // unknown code. `messagesOverride` lets a consumer override individual keys.
  locale = "pt-BR",
  messagesOverride = null,
  minimizable = true,
  closable = true,
  detectAudio = false,
  // undefined = host did not set it → the file's authored speed wins.
  // A number = explicit host override that beats it.
  //
  // NOTE these are multipliers RELATIVE to the footage's own frame rate, and
  // the result is held inside `fpsClamp`. They used to be absolute divisors
  // against a duration authored in the .ania, which is how `idleSpeed={6.4}`
  // — the preset most consumer apps copied — ended up playing at 128 fps.
  idleSpeed = undefined,
  talkSpeed = undefined,
  autoCalculateSpeed = true,
  // Playback is held to 24-30 fps by default so every avatar is consistent
  // regardless of what its .ania was authored at or what speed the host asks
  // for. `false` disables it (full legacy behaviour); `{min, max}` sets a
  // custom window.
  fpsClamp = undefined,
  /**
   * Crossfade, in ms, on every state change of a 2D avatar (idle -> talk,
   * talk -> idle, into and out of actions). The previous state's last frame
   * fades out over the new one, so clips generated separately (a smiling idle,
   * a neutral talk) do not cut. Frame timing and lip sync are unchanged.
   * `0` (or `false`) = hard switch, as before 1.23.0. prefers-reduced-motion
   * always switches hard. Needs runtime ext 2.3.0-crossfade or newer.
   */
  crossfadeMs = 120,
  startMinimized = false,
  preserveQuality = true,
  /**
   * How the avatar bitmap fits the stage when maximized: 'contain' (default,
   * whole avatar visible, letterboxed), 'cover' (fills the box, edges cropped),
   * or 'fill' (stretched). Minimized always uses 'cover' (round badge).
   */
  fit = 'contain',
  /**
   * How the avatar fits its box when MINIMIZED. `false` (default) = show the
   * whole avatar, just smaller (object-fit: contain — no crop). `true` = the
   * classic minimized badge that fills the round area and crops the edges
   * (object-fit: cover). Only affects the minimized state; `fit` governs
   * maximized.
   */
  cropMinimized = false,
  /** Força o avatar sempre acima de todos os outros elementos (default: true) */
  alwaysOnTop = true,
  /**
   * Renderiza embutido no fluxo do componente pai (position: relative, sem
   * portal para o body) em vez do widget flutuante fixo. Útil para páginas de
   * teste/galeria que mostram o avatar dentro de um painel próprio.
   */
  inline = false,
  // Mobile-friendly props
  mobileMinimizedSize = 60,
  draggable = true,
  mobileBreakpoint = 768,
  // Lip sync props
  // Default ON since 1.13.0. The sweep model works fully without any openness
  // map — branch C never consults one — so this costs nothing and no network.
  lipSyncEnabled = undefined,
  // Origem da API que guarda as configs de lip sync enviadas pelos criadores.
  // null = usa a mesma origem padrão do player desktop
  // (DEFAULT_LIP_SYNC_SERVER_URL). Aponte para um proxy próprio se preferir.
  lipSyncServerUrl = null,
  // Com lip sync ligado, procura sozinho uma config no servidor (pelo
  // contentHash do avatar) e aplica a MELHOR que encontrar — o mesmo que o
  // desktop faz ao abrir o arquivo, só que sem lista para o usuário escolher.
  // false = só usa o que veio dentro do .ania e as props.
  // Default OFF since 1.13.0, deliberately paired with lipSyncEnabled going ON.
  // Leaving BOTH on would make every host page issue a third-party request to
  // the lip sync server on mount: a CSP break, a privacy-notice item, and a new
  // hard dependency in the first-paint path. Not an acceptable side effect of a
  // rendering fix. Maps authored into the .ania still work with zero network.
  lipSyncAutoFetch = false,
  // Fixa uma config específica (id do /json-config/list) e pula a escolha
  // automática — útil para travar a versão que você já validou.
  lipSyncConfigId = null,
  // Quantas configs baixar para comparar antes de escolher (servidor guarda 10).
  lipSyncMaxCandidates = 5,
  // ({ source, configId, configName, isActive, score, candidates, keyframes })
  // depois que uma config é aplicada — para log/telemetria do host.
  onLipSyncConfig = null,
  lipSyncIntensity = undefined,
  lipSyncResponsiveness = undefined,
  // A3 sustain (desktop parity): how the mouth behaves during stable speech.
  // 'hold' freezes the anchor frame; 'wiggle' oscillates around it. When null,
  // the value from server config (if any) is used, else 'wiggle'.
  lipSyncSustainStyle = null,
  // Wiggle amplitude (1..6). null => server config value, else 5.
  lipSyncWiggleSpeed = null,
  // Action frame props
  actions = null,
  availableActions = null,
  ambientActions = true,
  ambientActionMinSeconds = 40,
  ambientActionMaxSeconds = 90,
  ambientActionIds = null,
  // O host informa interação que não pertence ao detector de áudio do avatar.
  isListening = false,
  isTyping = false,
  talking = false,
  enableActionHotkeys = true,
  // 3D only: show the webcam-mirror control (off by default; the visitor must still press "Ligar câmera").
  enableCamera3D = false,
  cameraControlPosition = 'bottom-right',
  // 3D framing: 'bust' = from the chest up (default), 'full' = whole body.
  framing3D = 'bust',
  // Arms that must never be moved by the camera (e.g. a character that always holds a lantern): { left: {upper:[x,y,z,w], lower:[x,y,z,w]} }.
  armHolds3D = {},
  bodyTracking3D = true,
  onActionStart,
  onActionEnd,
  // Initial action props
  initialAction = null,
  initialActionLoop = false,
  // Lip sync audio hookup
  lipSyncAudioRef = null,
  lipSyncHook = null,
  onLoad,
  // How much of the viewport's HEIGHT the avatar stage may occupy once the chat
  // is open, as a percentage. Below this the requested `height` wins, so on a
  // tall screen the number never comes into play; it only binds when the window
  // is too short for the size asked for.
  //
  // 34 is the shipped default. Lower it when the chat matters more than the
  // face — a flow with many options, or a host whose users run short windows.
  // Anything under 12 stops reading as a face at all, so it is floored there.
  avatarMaxHeightVh = 34,
  // Fired when the avatar cannot be shown at all: the runtime never arrived,
  // the .ania failed to load, or its frames are unusable. A host needs this to
  // keep working without a face — `AvatarChatbot` uses it to open the chat
  // anyway, which it otherwise never would, because it stays minimised until
  // the avatar reports loaded and a dead avatar never reports anything.
  onError,
  onTalkStart,
  onTalkEnd,
  onClose,
  onToggleMinimize,
  children
}, ref) => {
  // i18n translator (memoised on locale + override).
  const tr = useMemo(
    () => createTranslator(locale, messagesOverride || undefined),
    [locale, messagesOverride]
  );

  const containerRef = useRef(null);
  // 3D only: three size steps (1x, 1.35x, 1.7x of the host size) so the visitor can enlarge the avatar. Declared with the other
  // hooks, before any early return, so the hook order never changes.
  const [sizeStep3D, setSizeStep3D] = useState(0);
  const playerRef = useRef(null);
  const threeOptionsRef = useRef(null);
  threeOptionsRef.current = { lipSyncHook, onLoad, onError, talking, avatar3D };
  // Contract used by useAniaAvatarRef: ref.current.playerRef.current = player.
  const audioContextRef = useRef(null);
  const analyserRef = useRef(null);
  const animationFrameRef = useRef(null);
  const isLoadingRef = useRef(false);
  // What the loaded footage actually is, kept so a LIVE speed change can be
  // resolved the same way the load path resolved it (see the live-speed effect).
  const playbackBasisRef = useRef(null);
  const canvasObserverRef = useRef(null);
  const styleTagRef = useRef(null);
  const enforcingRef = useRef(false);
  const [isLoaded, setIsLoaded] = useState(false);
  const [isMinimized, setIsMinimized] = useState(startMinimized);
  const [isVisible, setIsVisible] = useState(true);
  const [error, setError] = useState(null);
  const [isTalking, setIsTalking] = useState(false);

  // Mobile and drag states
  const [isMobile, setIsMobile] = useState(false);
  const [dragPosition, setDragPosition] = useState(null);
  const [isDragging, setIsDragging] = useState(false);
  const isDraggingRef = useRef(false);
  const dragStartRef = useRef({ x: 0, y: 0 });
  const positionStartRef = useRef({ x: 0, y: 0 });
  const outerContainerRef = useRef(null);
  const hasDraggedRef = useRef(false);

  const ambientControls = useAmbientActions(isLoaded ? playerRef.current?.animationController : null, {
    ambientActions: avatar3D ? false : ambientActions, ambientActionMinSeconds, ambientActionMaxSeconds, ambientActionIds,
    actions, availableActions, visible: isVisible,
    isTalking: isTalking || talking, isListening, isTyping
  }, [avatarUrl, avatarPassword, externalAvatarData, authToken]);
  useImperativeHandle(ref, () => ({ playerRef,
    triggerResponseAction: ambientControls.triggerResponseAction,
    triggerGreetingAction: ambientControls.triggerGreetingAction
  }), [ambientControls.triggerResponseAction, ambientControls.triggerGreetingAction]);

  useEffect(() => {
    setIsMinimized(startMinimized);
  }, [startMinimized]);

  useEffect(() => {
    const checkMobile = () => {
      setIsMobile(window.innerWidth < mobileBreakpoint);
    };
    checkMobile();
    window.addEventListener('resize', checkMobile);
    return () => window.removeEventListener('resize', checkMobile);
  }, [mobileBreakpoint]);

  // Inject pulse keyframe for loading animation (must exist before avatar loads).
  // The id carries a version: a page that already has an older copy of the lib injected
  // `ania-pulse-keyframes` would otherwise never get the reduced-motion rule below.
  useEffect(() => {
    const id = 'ania-pulse-keyframes-2';
    if (!document.getElementById(id)) {
      const style = document.createElement('style');
      style.id = id;
      style.textContent =
        '@keyframes ania-pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.5; } }' +
        '@media (prefers-reduced-motion: reduce) { .ania-loading-dot { animation: none !important; } }';
      document.head.appendChild(style);
    }
  }, []);

  useEffect(() => {
    if (!isMinimized) {
      setDragPosition(null);
    }
  }, [isMinimized]);

  const handleDragStart = (e) => {
    if (!draggable || !isMinimized) return;

    e.preventDefault();
    e.stopPropagation();
    isDraggingRef.current = true;
    setIsDragging(true);
    hasDraggedRef.current = false;

    const touch = e.touches?.[0] || e;
    dragStartRef.current = { x: touch.clientX, y: touch.clientY };

    if (outerContainerRef.current) {
      const rect = outerContainerRef.current.getBoundingClientRect();
      positionStartRef.current = { x: rect.left, y: rect.top };
    }
  };

  const handleDragMove = (e) => {
    if (!isDraggingRef.current) return;

    e.preventDefault();
    const touch = e.touches?.[0] || e;
    const deltaX = touch.clientX - dragStartRef.current.x;
    const deltaY = touch.clientY - dragStartRef.current.y;

    if (Math.abs(deltaX) > 5 || Math.abs(deltaY) > 5) {
      hasDraggedRef.current = true;
    }

    let newX = positionStartRef.current.x + deltaX;
    let newY = positionStartRef.current.y + deltaY;

    const size = isMobile ? mobileMinimizedSize : Math.floor(width / 2);
    newX = Math.max(0, Math.min(window.innerWidth - size, newX));
    newY = Math.max(0, Math.min(window.innerHeight - size, newY));

    setDragPosition({ x: newX, y: newY });
  };

  const handleDragEnd = (e) => {
    if (isDraggingRef.current) {
      e?.preventDefault();
      e?.stopPropagation();

      // If no actual drag movement occurred, treat as a tap/click to toggle minimize
      if (!hasDraggedRef.current && minimizable) {
        hasDraggedRef.current = true; // Prevent the subsequent click event from double-toggling
        toggleMinimize();
      }
    }
    isDraggingRef.current = false;
    setIsDragging(false);
  };

  useEffect(() => {
    if (!draggable || !isMinimized) return;

    const moveHandler = (e) => handleDragMove(e);
    const endHandler = (e) => handleDragEnd(e);

    window.addEventListener('touchmove', moveHandler, { passive: false });
    window.addEventListener('touchend', endHandler);
    window.addEventListener('mousemove', moveHandler);
    window.addEventListener('mouseup', endHandler);

    return () => {
      window.removeEventListener('touchmove', moveHandler);
      window.removeEventListener('touchend', endHandler);
      window.removeEventListener('mousemove', moveHandler);
      window.removeEventListener('mouseup', endHandler);
    };
  }, [draggable, isMinimized, isMobile]);

  useEffect(() => {
    if (avatar3D || !detectAudio || !isLoaded || !playerRef.current) return;

    let isActive = true;

    const setupAudioDetection = async () => {
      try {
        const audioContext = new (window.AudioContext || window.webkitAudioContext)();
        audioContextRef.current = audioContext;
        const analyser = audioContext.createAnalyser();
        analyser.fftSize = 2048;
        analyser.smoothingTimeConstant = 0.8;
        analyserRef.current = analyser;
        const destination = audioContext.destination;
        const source = audioContext.createMediaStreamDestination();
        analyser.connect(destination);

        const detectAudioLoop = () => {
          var _a;
          if (!analyserRef.current || !isActive) return;

          const dataArray = new Uint8Array(analyserRef.current.frequencyBinCount);
          analyserRef.current.getByteFrequencyData(dataArray);
          let sum = 0;
          for (let i = 0; i < dataArray.length; i++) {
            sum += dataArray[i];
          }
          const average = sum / dataArray.length;
          const threshold = 10;
          const wasTalking = isTalking;
          const nowTalking = average > threshold;
          if (nowTalking !== wasTalking) {
            setIsTalking(nowTalking);
            if ((_a = playerRef.current) == null ? void 0 : _a.animationController) {
              playerRef.current.animationController.setTalkingState(nowTalking);
            }
            if (nowTalking && onTalkStart) {
              onTalkStart();
            } else if (!nowTalking && onTalkEnd) {
              onTalkEnd();
            }
          }
          animationFrameRef.current = requestAnimationFrame(detectAudioLoop);
        };

        const handleVisibilityForAudio = () => {
          if (!document.hidden && isActive && analyserRef.current) {
            if (animationFrameRef.current) {
              cancelAnimationFrame(animationFrameRef.current);
            }
            detectAudioLoop();
          }
        };

        document.addEventListener('visibilitychange', handleVisibilityForAudio);

        detectAudioLoop();

        return () => {
          document.removeEventListener('visibilitychange', handleVisibilityForAudio);
        };
      } catch (err) {
        console.error("[AniaAvatar] Error setting up audio detection:", err);
      }
    };

    const cleanup = setupAudioDetection();

    return () => {
      isActive = false;
      if (animationFrameRef.current) {
        cancelAnimationFrame(animationFrameRef.current);
      }
      if (audioContextRef.current) {
        audioContextRef.current.close();
      }
      if (cleanup && typeof cleanup.then === 'function') {
        cleanup.then(cleanupFn => cleanupFn && cleanupFn());
      }
    };
  }, [detectAudio, isLoaded, onTalkStart, onTalkEnd]);

  useEffect(() => {
    if (playerRef.current && playerRef.current.setTalkingState) {
      playerRef.current.setTalkingState(isTalking);
    }
  }, [isTalking]);

  // ===== Visibility gate: animate whenever the avatar can be seen =====
  //
  // A quiet avatar plays its idle loop for as long as it is on screen, like the
  // desktop Ania Player. The frame loop stops only when nobody can see it:
  //   - the tab is hidden (the browser also stops rAF there), or
  //   - the avatar box is outside the viewport / has no size (IntersectionObserver).
  // It resumes as soon as either comes back. prefers-reduced-motion is handled by
  // the runtime (ext 2.2.0): the idle holds still while speech keeps moving.
  //
  // This is NOT the 1.17 "render governor" that 1.18.1 removed: nothing here
  // pauses a visible avatar for being minimised or "idle".
  const offscreenRef = useRef(false);
  const resumePlayer = () => {
    const p = playerRef.current;
    if (!p || typeof p.play !== 'function') return;
    if (typeof document !== 'undefined' && document.hidden) return;
    if (offscreenRef.current) return;
    try {
      p.play();
    } catch (err) {
      console.error("[AniaAvatar] Error reactivating:", err);
    }
  };
  const pausePlayer = () => {
    const p = playerRef.current;
    if (p && typeof p.pause === 'function') {
      try { p.pause(); } catch (e) { /* player already torn down */ }
    }
  };

  useEffect(() => {
    if (!isLoaded || typeof IntersectionObserver === 'undefined') return;
    const el = containerRef.current;
    if (!el) return;
    const io = new IntersectionObserver((entries) => {
      const entry = entries[entries.length - 1];
      if (!entry) return;
      const off = !entry.isIntersecting;
      if (off === offscreenRef.current) return;
      offscreenRef.current = off;
      if (off) pausePlayer();
      else resumePlayer();
    }, { threshold: 0 });
    io.observe(el);
    return () => {
      io.disconnect();
      offscreenRef.current = false;
    };
  }, [isLoaded]);

  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.hidden) {
        pausePlayer();
        return;
      }
      if (playerRef.current) {
        resumePlayer();

        // Re-assert the talk state ONLY when this component's own audio
        // detection owns it (detectAudio mode). In chatbot/host-driven mode
        // the local `isTalking` is always false — forcing it here froze the
        // mouth whenever the user returned to the tab mid-speech.
        if (detectAudio && playerRef.current.animationController) {
          playerRef.current.animationController.setTalkingState(isTalking);
        }
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);

    // Safety net: if anything stopped the loop while the avatar is visible,
    // start it again. resumePlayer() is a no-op off screen or in a hidden tab.
    const keepaliveInterval = setInterval(() => {
      if (isLoaded && playerRef.current && playerRef.current.animationController) {
        resumePlayer();
      }
    }, 30000);

    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      clearInterval(keepaliveInterval);
    };
  }, [isTalking, isLoaded, detectAudio]);

  useEffect(() => {
    if (avatar3D) return;
    // Cada troca tem sua própria carga: respostas antigas não podem recriar o player.
    let cancelled = false;
    let checkInterval = null;
    let initialActionTimer = null;
    setIsLoaded(false);
    setError(null);
    playbackBasisRef.current = null;
    const loadAvatar = async () => {
      var _a, _b, _c;
      console.log('[AniaAvatar] loadAvatar called', { isLoading: isLoadingRef.current, hasAniaPlayer: !!window.AniaPlayer, hasContainer: !!containerRef.current, hasPlayer: !!playerRef.current });
      if (isLoadingRef.current) {
        console.log('[AniaAvatar] Already loading, skipping');
        return;
      }
      if (!window.AniaPlayer) {
        console.error('[AniaAvatar] AniaPlayer not loaded on window');
        setError(tr.t("avatar.error.playerNotLoaded"));
        if (onError) onError(new Error("AniaPlayer runtime not available"));
        return;
      }
      if (!containerRef.current) {
        console.warn('[AniaAvatar] containerRef.current is null, skipping');
        return;
      }
      if (playerRef.current) {
        console.log('[AniaAvatar] Player already exists, skipping');
        return;
      }
      isLoadingRef.current = true;
      const startTime = performance.now();
      try {
        let avatarData;
        if (avatarUrl) {
          const fetchStart = performance.now();

          const cachedData = await getCachedAvatar(avatarUrl);
          if (cancelled) return;

          if (cachedData) {
            if (avatarUrl.endsWith(".ania")) {
              avatarData = cachedData;
            } else {
              avatarData = cachedData;
            }
          } else {
            const fetchOptions = {
              cache: 'force-cache',
            };
            if (authToken) {
              fetchOptions.headers = {
                'Authorization': `Bearer ${authToken}`
              };
            }

            const response = await fetch(avatarUrl, fetchOptions);
            if (cancelled) return;

            if (!response.ok) {
              throw new Error(`Failed to load avatar: ${response.status} ${response.statusText}`);
            }

            if (avatarUrl.endsWith(".ania")) {
              const encryptedData = await response.arrayBuffer();
              // MARKET v3.0 files are plain JSON — openable without a password,
              // so only require one when the file is actually encrypted.
              if ((avatarPassword === undefined || avatarPassword === null) && !isPlainMarketAnia(encryptedData)) {
                throw new Error(tr.t("avatar.error.passwordRequired"));
              }
              avatarData = await decryptAniaFile(encryptedData, avatarPassword ?? "");
              if (cancelled) return;

              await setCachedAvatar(avatarUrl, avatarData, true);
            } else {
              avatarData = await response.json();
              if (cancelled) return;
              await setCachedAvatar(avatarUrl, avatarData, false);
            }
          }
        } else if (externalAvatarData) {
          avatarData = externalAvatarData;
        } else {
          throw new Error(tr.t("avatar.error.noSource"));
        }

        if (cancelled) return;

        // Only MARKETPLACE files play in a browser. A PERSONAL/licensed export
        // keeps its frames AES-encrypted and needs the DESKTOP AniaPlayer (which
        // fetches the decrypt key from the license server using a hardware id) —
        // in the web player every frame decode fails and the bundle loops
        // `Erro ao carregar frame N` forever over a blank canvas. Fail loudly
        // here instead, and drop the cache entry so re-uploading a MARKETPLACE
        // file at the same URL isn't shadowed by the bad one.
        const framesInfo = inspectAvatarFrames(avatarData);
        if (!framesInfo.playable) {
          if (avatarUrl) await deleteCachedAvatar(avatarUrl);
          const message =
            framesInfo.reason === 'no-frames'
              ? tr.t("avatar.error.noFrames")
              : tr.t("avatar.error.encryptedFrames", {
                  type: framesInfo.licenseType || 'PERSONAL',
                });
          console.error(`[AniaAvatar] ${message}`, {
            avatarUrl,
            licenseType: framesInfo.licenseType,
            frameCount: framesInfo.frameCount,
            reason: framesInfo.reason,
          });
          throw new Error(message);
        }

        // What the footage actually IS. Everything downstream is relative to
        // this rather than to a duration baked into the file, which is what
        // makes a given speed value mean the same thing on every avatar.
        const { fps: nativeFps, source: fpsSource } = resolveNativeFps(avatarData);
        const clampCfg = normalizeFpsClamp(fpsClamp);

        if (detectAudio) {
          warnDeprecated(
            'detectAudio',
            'detectAudio is deprecated and has never worked. Its analyser was created ' +
              'but no audio source was ever connected to it, so getByteFrequencyData ' +
              'always read zeros and the mouth never opened. Use lipSyncEnabled (now on ' +
              'by default) instead.'
          );
        }
        if (lipSyncAudioRef) {
          warnDeprecated(
            'lipSyncAudioRef',
            'lipSyncAudioRef is accepted but has never been read. Pass lipSyncHook, or ' +
              'let <AvatarChatbot> wire the analyser for you.'
          );
        }
        if (autoCalculateSpeed === false) {
          warnDeprecated(
            'autoCalculateSpeed',
            'autoCalculateSpeed is deprecated and ignored. It disabled an fps→multiplier ' +
              'heuristic that no longer exists: playback is now derived from the .ania\'s real ' +
              'frame rate and held inside fpsClamp (24-30 fps by default). Use fpsClamp instead.'
          );
        }

        // Speed precedence (lowest → highest):
        //   1 (play as shot) < .ania authored speed < explicit host prop.
        // The file's authored speeds carry the creator's intent for hosts that
        // DON'T set a speed. An explicit host prop (e.g. the
        // AvatarConfigurator's sliders) is a deliberate override and must win —
        // previously the file clobbered it, so changing idleSpeed/talkSpeed in
        // the configurator did nothing.
        //
        // The old fps→multiplier heuristic (`calculateOptimalSpeeds`, fps/10
        // and fps/5) used to sit between those two tiers. It is gone: it
        // produced a dimensionless number that was then used as a divisor
        // against a millisecond duration, which is how playback ended up
        // anywhere between 56 and 128 fps depending on the app.
        let finalIdleSpeed = 1;
        let finalTalkSpeed = 1;
        const fileAnim = avatarData.animation || {};
        if (typeof fileAnim.idleSpeedSliderValue === 'number' && fileAnim.idleSpeedSliderValue > 0) {
          finalIdleSpeed = fileAnim.idleSpeedSliderValue;
        }
        if (typeof fileAnim.talkSpeedSliderValue === 'number' && fileAnim.talkSpeedSliderValue > 0) {
          finalTalkSpeed = fileAnim.talkSpeedSliderValue;
        }
        if (typeof idleSpeed === 'number' && idleSpeed > 0) finalIdleSpeed = idleSpeed;
        if (typeof talkSpeed === 'number' && talkSpeed > 0) finalTalkSpeed = talkSpeed;

        // Fold the speeds into real millisecond intervals here, clamped. Two
        // reasons to do it on this side rather than leaving it all to the
        // runtime: the ten consumer apps the distributor does not know about
        // will never receive an updated aniaplayer.min.js, and an OLD runtime
        // handed an fps-correct duration with a neutral slider computes
        // `duration / 1 / 1` — i.e. exactly the right answer, with no update.
        // A value that asks for more than twice the window's ceiling is not a
        // multiplier, it is a legacy divisor (idleSpeed=6.4 against a 25 fps
        // file asks for 160 fps). Reading it as "no opinion" plays the footage
        // as shot instead of pinning every legacy app to the fastest rate the
        // window allows — the "talk frames run too fast" report.
        playbackBasisRef.current = { nativeFps, clamp: clampCfg };
        const idleReq = resolveSpeed({ nativeFps, speed: finalIdleSpeed, clamp: clampCfg });
        const talkReq = resolveSpeed({ nativeFps, speed: finalTalkSpeed, clamp: clampCfg });
        const idleIntervalMs = frameIntervalMs({
          nativeFps,
          speed: idleReq.speed,
          clamp: clampCfg
        });
        const talkIntervalMs = frameIntervalMs({
          nativeFps,
          speed: talkReq.speed,
          clamp: clampCfg
        });
        console.log(
          `[AniaAvatar] fps ${nativeFps.toFixed(2)} (${fpsSource}) → idle ` +
            `${(1000 / idleIntervalMs).toFixed(1)}fps / talk ${(1000 / talkIntervalMs).toFixed(1)}fps` +
            (clampCfg ? ` [clamped ${clampCfg.min}-${clampCfg.max}]` : ' [unclamped]')
        );

        // Say out loud when a requested speed was clamped away. A host that
        // passes the legacy `talkSpeed={5.3}` is asking for 132 fps against a
        // 25 fps file; the clamp quietly delivers 30 and every value above
        // ~1.2 then looks identical — "changing talkSpeed does nothing", which
        // is how it was reported. One line per avatar load, naming the number
        // that would actually make a difference.
        if (clampCfg) {
          const ceiling = (clampCfg.max / nativeFps).toFixed(2);
          const explain = (label, requested, intervalMs) => {
            const got = 1000 / intervalMs;
            if (Math.abs(requested.requestedFps - got) < 0.05) return;
            const why = requested.legacy
              ? `is a legacy divisor, not a multiplier, so it was IGNORED and the footage plays as shot`
              : `was clamped by fpsClamp ${clampCfg.min}-${clampCfg.max}`;
            console.warn(
              `[AniaAvatar] ${label}=${requested.speed === 1 && requested.legacy ? 'legacy value' : requested.speed} ` +
                `asks for ${requested.requestedFps.toFixed(1)}fps on ${nativeFps.toFixed(1)}fps footage; it ${why}. ` +
                `Playback is ${got.toFixed(1)}fps. ${label} only changes anything between ` +
                `${(clampCfg.min / nativeFps).toFixed(2)} and ${ceiling} — outside that, widen or ` +
                `disable the window with fpsClamp={{min,max}} / fpsClamp={false}.`
            );
          };
          explain('idleSpeed', idleReq, idleIntervalMs);
          explain('talkSpeed', talkReq, talkIntervalMs);
        }

        const PlayerClass = window.AniaPlayer.AniaPlayer || window.AniaPlayer.default || window.AniaPlayer;

        let canvasWidth = width;
        let canvasHeight = height;

        // Size the drawing buffer to the FRAMES' native aspect ratio. The player
        // bundle draws each frame stretched to the buffer
        // (drawImage(frame, 0, 0, canvas.width, canvas.height)); if the buffer
        // keeps the square width/height props while the frames are portrait, a
        // tall avatar gets squashed/cut and the element-level object-fit can't
        // recover it (a square buffer has nothing to letterbox). Prefer the
        // authored video.width/height; otherwise DECODE the first frame up front
        // (awaited — not the old async onload that raced playerRef and squashed
        // the first frames) so the buffer matches the avatar before it draws.
        if (avatarData.video) {
          if (avatarData.video.width && avatarData.video.height) {
            canvasWidth = avatarData.video.width;
            canvasHeight = avatarData.video.height;
          } else if (avatarData.video.frames && avatarData.video.frames.length > 0) {
            const dims = await new Promise((resolve) => {
              const img = new Image();
              img.onload = () => resolve({ w: img.naturalWidth, h: img.naturalHeight });
              img.onerror = () => resolve(null);
              img.src = `data:image/webp;base64,${avatarData.video.frames[0]}`;
            });
            if (dims && dims.w > 0 && dims.h > 0) {
              canvasWidth = dims.w;
              canvasHeight = dims.h;
            }
          }
        }

        // Container went away while we were decoding — bail cleanly.
        if (cancelled) return;
        if (!containerRef.current) {
          isLoadingRef.current = false;
          return;
        }

        if (!containerRef.current) {
          console.error('[AniaAvatar] containerRef became null after fetch!');
          isLoadingRef.current = false;
          return;
        }
        console.log('[AniaAvatar] Creating player with container:', containerRef.current, 'size:', canvasWidth, 'x', canvasHeight);
        const player = new PlayerClass(containerRef.current, {
          transparent: true,
          chroma_enabled: false,
          audio_enabled: false,
          width: canvasWidth,
          height: canvasHeight,
          auto_start: false,
          crossfade_ms: crossfadeMs === false ? 0 : crossfadeMs
        });
        player.fileData = avatarData;

        player.canvas.width = canvasWidth;
        player.canvas.height = canvasHeight;
        player.canvas.style.position = 'absolute';
        player.canvas.style.top = '0';
        player.canvas.style.left = '0';
        player.canvas.style.width = '100%';
        player.canvas.style.height = '100%';
        player.canvas.style.objectFit = isMinimized ? (cropMinimized ? 'cover' : 'contain') : fit;
        player.canvas.style.display = 'block';

        const animationConfig = {
          ...avatarData.animation,
          idle_range_low: Math.floor(fileAnim.idleRangeLowValue ?? 0),
          idle_range_high: Math.floor(fileAnim.idleRangeHighValue ?? 321),
          talk_range_low: Math.floor(fileAnim.talkRangeLowValue ?? 327),
          talk_range_high: Math.floor(fileAnim.talkRangeHighValue ?? 834),
          current_frame_index: avatarData.animation.currentFrameIndex || 0,
          frame_count: avatarData.video.frames.length,
          is_talking: false,
          is_transitioning: false,
          reverse_idle_selected: avatarData.animation.reverseIdleSelected || false,
          reverse_talk_selected: avatarData.animation.reverseTalkSelected || false,
          // Neutral on purpose: the speed multipliers are already folded into
          // idle_frame_duration / talk_cycle_duration below. Passing them here
          // as well would apply them TWICE (the runtime divides the duration by
          // this slider), which is the 128 fps bug all over again.
          idle_speed_slider_value: 1,
          talk_speed_slider_value: 1,
          transition_speed_slider_value: avatarData.animation.transitionSpeedSliderValue || 0,
          idle_start_positions: avatarData.animation.idleStartPositions || [],
          talk_start_positions: avatarData.animation.talkStartPositions || []
        };
        const configState = {
          ...avatarData.config,
          idle_frame_duration: idleIntervalMs,
          talk_cycle_duration: talkIntervalMs,
          transition_duration: avatarData.config.transitionDuration || 10,
          // Read by the updated runtime's getFrameDuration override, so live
          // setIdleSpeed/setTalkSpeed calls get re-clamped too. An older
          // runtime ignores these and still plays correctly, because the two
          // durations above are already right.
          ania_native_fps: nativeFps,
          ania_fps_clamp: clampCfg
        };
        const AnimationController = window.AniaPlayer.AnimationController;
        player.animationController = new AnimationController(
          animationConfig,
          configState,
          avatarData.video.frames.length
        );
        // Action displacement moves (action.displacements[] in the .ania)
        // translate the avatar container while the action plays (browser
        // equivalent of the desktop's OS-window nudge). Target the container
        // div, NOT the canvas: enforceCanvasStyles() strips/overrides the
        // canvas transform on every style mutation. Consumed by the modern
        // player bundle; older bundles ignore the field.
        player.animationController.displacementTarget = containerRef.current || player.canvas;
        // Configure action frames from avatar data
        if (avatarData.actions && avatarData.actions.length > 0 && player.animationController.configureActions) {
          player.animationController.configureActions(avatarData.actions);
        } else if (actions && actions.length > 0 && player.animationController.configureActions) {
          player.animationController.configureActions(actions);
        }

        // Configure lip sync. Priority per knob: explicit component props >
        // values authored into the .ania (lipsync.opennessMap + lipsync.tuning,
        // written by the web studio / desktop) > server config > defaults.
        // A validated file also carries the creator's enabled choice unless
        // the host overrides it. Without a server URL we configure local lip sync so
        // the knobs apply to audio-driven (FFT) lip sync.
        const talkLow = animationConfig.talk_range_low;
        const talkHigh = animationConfig.talk_range_high;
        const embeddedLipSync = readEmbeddedLipSync(avatarData, talkLow, talkHigh);
        const fileOpennessMap = embeddedLipSync?.opennessMap;
        const lipProps = {
          enabled: lipSyncEnabled,
          intensity: lipSyncIntensity,
          responsiveness: lipSyncResponsiveness,
          sustainStyle: lipSyncSustainStyle,
          wiggleSpeed: lipSyncWiggleSpeed
        };
        const lipSyncActive = resolveLipSyncSettings(embeddedLipSync, lipProps).enabled;
        if (lipSyncActive && player.animationController.configureLipsSync) {
          const applyLipSync = (lipConfig) => {
            const lip = resolveLipSyncSettings(embeddedLipSync, lipProps, lipConfig, talkLow, talkHigh);
            player.animationController.configureLipsSync(
              lip.enabled,
              lip.intensity,
              lip.responsiveness,
              lip.opennessMap,
              lip.sustainStyle,
              lip.wiggleSpeed
            );
          };

          // Config do servidor: o criador (ou a comunidade) sobe o .json de lip
          // sync pelo player desktop / studio, e ele fica atrelado ao
          // contentHash do avatar. Buscamos sozinhos, como o desktop faz ao
          // abrir o arquivo — só que aqui não há ninguém para escolher entre os
          // uploads, então `fetchBestLipSyncConfig` baixa os candidatos e fica
          // com o de melhor cobertura/amplitude (ver scoreLipSyncConfig).
          //
          // Assíncrono de propósito: o avatar já está tocando com o que veio no
          // arquivo, e a config do servidor completa o que faltar. Nada
          // aqui pode atrasar o primeiro frame.
          const serverUrl = lipSyncAutoFetch
            ? (lipSyncServerUrl || DEFAULT_LIP_SYNC_SERVER_URL)
            : lipSyncServerUrl;

          if (serverUrl) {
            const talkLowForFetch = talkLow;
            const talkHighForFetch = talkHigh;

            // O .ania do studio já traz contentHash; o licenciado traz dentro de
            // `license`. Só no último caso recalculamos a partir dos frames
            // (mesma conta do desktop e do studio).
            const resolveContentHash = async () => {
              if (avatarData.contentHash) return avatarData.contentHash;
              if (avatarData.license && avatarData.license.contentHash) return avatarData.license.contentHash;
              return computeContentHash(avatarData.video && avatarData.video.frames);
            };

            resolveContentHash()
              .then((contentHash) => {
                if (!contentHash) return null;
                if (lipSyncConfigId) {
                  return fetchLipSyncConfigById(serverUrl, lipSyncConfigId).then((config) =>
                    config
                      ? { config, configId: lipSyncConfigId, configName: null, isActive: false, score: null, candidates: 1 }
                      : null
                  );
                }
                return fetchBestLipSyncConfig(serverUrl, contentHash, {
                  talkLow: talkLowForFetch,
                  talkHigh: talkHighForFetch,
                  maxCandidates: lipSyncMaxCandidates
                });
              })
              .then((best) => {
                // Componente desmontado (ou avatar trocado) enquanto a rede
                // respondia: aplicar agora mexeria num player morto.
                if (cancelled || playerRef.current !== player) return;
                applyLipSync(best ? best.config : null);
                if (best) {
                  console.log(
                    `[AniaAvatar] Lip sync config from server: "${best.configName || best.configId || 'default'}"` +
                    ` (score ${best.score == null ? 'n/a' : best.score.toFixed(1)} de ${best.candidates} candidata(s))`
                  );
                  if (onLipSyncConfig) {
                    onLipSyncConfig({
                      source: 'server',
                      configId: best.configId,
                      configName: best.configName,
                      isActive: best.isActive,
                      score: best.score,
                      candidates: best.candidates,
                      keyframes: (best.config && best.config.lips_sync_keyframes) || []
                    });
                  }
                } else if (onLipSyncConfig) {
                  onLipSyncConfig({
                    source: fileOpennessMap ? 'file' : 'props',
                    configId: null,
                    configName: null,
                    isActive: false,
                    score: null,
                    candidates: 0,
                    keyframes: []
                  });
                }
              })
              .catch((err) => {
                console.warn('[AniaAvatar] Lip sync config fetch failed:', err);
                if (cancelled || playerRef.current !== player) return;
                applyLipSync(null);
              });
            // Enquanto a rede responde, vale o que veio no arquivo/props.
            applyLipSync(null);
          } else {
            applyLipSync(null);
          }
        }

        // Wire lip sync audio callbacks if provided
        if (lipSyncHook && player.animationController) {
          const ctrl = player.animationController;
          // getRmsFn is what the voicing gate reads: its 0.020 threshold is
          // calibrated in RMS, and a peak reading (getAmplitude) is 2-3x higher
          // for speech and would trip the gate on transients. Older runtimes
          // don't look for it and fall back to getAmplitudeFn, so setting all
          // of them keeps a stale aniaplayer.min.js working.
          ctrl.getRmsFn = lipSyncHook.getRms;
          ctrl.getAmplitudeFn = lipSyncHook.getAmplitude;
          ctrl.getSpectralOpennessFn = lipSyncHook.getSpectralOpenness;
          ctrl.getSpectralFluxFn = lipSyncHook.getSpectralFlux;
        }

        player.play();
        playerRef.current = player;
        setIsLoaded(true);
        isLoadingRef.current = false;
        console.log('[AniaAvatar] Avatar loaded successfully!');

        if (onLoad) {
          onLoad(player);
        }

        // Trigger initial action after load
        if (initialAction && player.animationController.triggerAction) {
          initialActionTimer = setTimeout(() => {
            if (cancelled || playerRef.current !== player) return;
            player.animationController.triggerAction(initialAction);
            if (initialActionLoop) {
              player.animationController.onActionCompleteCallback = () => {
                if (!cancelled && initialActionLoop && playerRef.current === player && player.animationController) {
                  initialActionTimer = setTimeout(() => {
                    if (cancelled || playerRef.current !== player) return;
                    player.animationController.triggerAction(initialAction);
                  }, 100);
                }
              };
            }
          }, 200);
        }
      } catch (err) {
        if (cancelled) return;
        console.error("[AniaAvatar] Error loading avatar:", err);
        setError(tr.t("avatar.error.loadFailed", { error: (err && err.message ? err.message : String(err)) }));
        if (onError) onError(err instanceof Error ? err : new Error(String(err)));
        isLoadingRef.current = false;
      }
    };
    console.log('[AniaAvatar] useEffect running, window.AniaPlayer:', !!window.AniaPlayer);
    if (window.AniaPlayer) {
      loadAvatar();
    } else {
      console.log('[AniaAvatar] Waiting for AniaPlayer script...');
      // This wait used to be unbounded, and it never set `error`. When a host
      // page ships no `/player/aniaplayer.min.js` — which two apps in the fleet
      // genuinely do not — the widget polled every 100 ms forever and rendered
      // "Carregando avatar..." for the life of the tab. Worse, `isAvatarLoaded`
      // stayed false, so `AvatarChatbot` kept the widget minimised and the chat,
      // which works perfectly well with no avatar at all, could not be opened.
      //
      // A missing global is not a slow global: the script tag either resolves or
      // it does not. Give it a real window, then call it what it is, so the
      // failure path (which does un-minimise) can run.
      // Wall clock, NOT a tick count. Counting `waited += TICK` assumes the
      // interval actually fires every TICK ms, and it does not: a background or
      // hidden tab is throttled to roughly one timer callback per minute, so a
      // tick-counted "15 s" became two and a half HOURS on a tab the user had
      // switched away from — which is exactly when a phone user leaves a page
      // sitting. Elapsed time is the thing being measured, so measure it.
      const waitStartedAt = Date.now();
      checkInterval = setInterval(() => {
        if (window.AniaPlayer) {
          console.log('[AniaAvatar] AniaPlayer found after wait!');
          clearInterval(checkInterval);
          loadAvatar();
          return;
        }
        if (Date.now() - waitStartedAt >= PLAYER_WAIT_TIMEOUT_MS) {
          clearInterval(checkInterval);
          console.error(
            '[AniaAvatar] window.AniaPlayer never appeared after ' +
            (PLAYER_WAIT_TIMEOUT_MS / 1000) + 's. Is <script src=".../aniaplayer.min.js"> ' +
            'present on the host page and returning 200?'
          );
          isLoadingRef.current = false;
          setError(tr.t("avatar.error.playerNotLoaded"));
          if (onError) onError(new Error("AniaPlayer runtime not available"));
        }
      }, PLAYER_WAIT_TICK_MS);
    }
    return () => {
      cancelled = true;
      if (checkInterval) clearInterval(checkInterval);
      if (initialActionTimer) clearTimeout(initialActionTimer);
      if (playerRef.current) {
        try {
          if (playerRef.current.stop) {
            playerRef.current.stop();
          }
          if (playerRef.current.animationController) {
            if (playerRef.current.animationController.cleanup) {
              playerRef.current.animationController.cleanup();
            }
            playerRef.current.animationController = null;
          }
          if (playerRef.current.canvas) {
            const ctx = playerRef.current.canvas.getContext("2d");
            if (ctx) {
              ctx.clearRect(0, 0, playerRef.current.canvas.width, playerRef.current.canvas.height);
            }
            // Remove canvas from DOM to prevent ghost elements on remount
            if (playerRef.current.canvas.parentNode) {
              playerRef.current.canvas.parentNode.removeChild(playerRef.current.canvas);
            }
          }
          playerRef.current.fileData = null;
          playerRef.current = null;
        } catch (err) {
          console.error("[AniaAvatar] Error cleaning up:", err);
        }
      }
      isLoadingRef.current = false;
    };
  }, [avatarUrl, avatarPassword, externalAvatarData, authToken, preserveQuality, !!avatar3D]);

  // Same stage and conversation, optional renderer; never waits for the 2D global.
  useEffect(() => {
    if (!avatar3D || !containerRef.current || !isVisible) return;
    let cancelled = false;
    let adapter = null;
    setIsLoaded(false); setError(null); playbackBasisRef.current = null;
    import('../three/player-adapter.js').then(async ({ create3DPlayerAdapter }) => {
      if (cancelled || !containerRef.current) return;
      adapter = create3DPlayerAdapter(containerRef.current, {
        getRms: () => threeOptionsRef.current.lipSyncHook?.getRms?.() || 0,
        getBands: () => threeOptionsRef.current.lipSyncHook?.getBands?.() || null,
      });
      await adapter.load(avatar3D);
      if (cancelled) { adapter.dispose(); return; }
      adapter.applySettings(threeOptionsRef.current.avatar3D || avatar3D);
      adapter.setTalkingState(threeOptionsRef.current.talking);
      playerRef.current = adapter; setIsLoaded(true);
      threeOptionsRef.current.onLoad?.(adapter);
    }).catch((err) => {
      adapter?.dispose();
      if (!cancelled) { setError(err.message); threeOptionsRef.current.onError?.(err); }
    });
    return () => {
      cancelled = true; adapter?.dispose();
      if (playerRef.current === adapter) playerRef.current = null;
    };
  }, [avatar3D?.model, avatar3D?.name, isVisible]);

  useEffect(() => {
    if (avatar3D && playerRef.current?.animationController?.is3D) {
      playerRef.current.applySettings(avatar3D);
      playerRef.current.setTalkingState(talking);
    }
  }, [avatar3D, talking]);

  const [CameraControl3D, setCameraControl3D] = useState(null);
  // 'bust' (default for the web player: waist up) or 'full' (whole body, opt in by the host).
  useEffect(() => {
    if (isLoaded && avatar3D) playerRef.current?.setFraming?.(framing3D);
  }, [framing3D, isLoaded, !!avatar3D]);
  // Same behaviour as the .ania actions (useActionFrames): the hotkey works anywhere on the page, not only while the
  // avatar has focus, and never while the visitor is typing. 1-9 pick the nth action, Escape cancels it.
  useEffect(() => {
    if (!avatar3D || !enableActionHotkeys || !isLoaded) return;
    const onKey = (event) => {
      if (event.repeat || event.isComposing || event.ctrlKey || event.altKey || event.metaKey || event.defaultPrevented) return;
      const target = event.target;
      if (target?.closest?.('input,textarea,select,[contenteditable="true"],[contenteditable=""]') || target?.isContentEditable) return;
      const ctrl = playerRef.current?.animationController;
      if (!ctrl?.is3D) return;
      if (event.key === 'Escape') { if (ctrl.isActionPlaying()) { event.preventDefault(); ctrl.cancelAction(); } return; }
      if (!/^[1-9]$/.test(event.key)) return;
      const action = ctrl.getActions()[Number(event.key) - 1];
      if (action) { event.preventDefault(); ctrl.triggerAction(action.id); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [!!avatar3D, enableActionHotkeys, isLoaded]);
  useEffect(() => {
    if (!avatar3D || !enableCamera3D || CameraControl3D) return;
    let cancelled = false;
    import('../three/CameraControl.jsx').then((mod) => { if (!cancelled) setCameraControl3D(() => mod.default); }).catch(() => {});
    return () => { cancelled = true; };
  }, [!!avatar3D, enableCamera3D]);

  // Live-apply the crossfade length (runtime ext 2.3.0+; older runtimes ignore it).
  useEffect(() => {
    const player = playerRef.current;
    if (!isLoaded || !player || !player.config) return;
    const ms = crossfadeMs === false ? 0 : crossfadeMs;
    if (typeof player.setCrossfadeMs === 'function') player.setCrossfadeMs(ms);
    else player.config.crossfade_ms = ms;
  }, [isLoaded, crossfadeMs]);

  // Live-apply idle/talk speed when the host changes the props AFTER load — the
  // load effect above resolves speed only once at creation, so without this a
  // configurator slider (or any runtime prop change) never reached the running
  // animation. The browser controller exposes setIdleSpeed/setTalkSpeed — the
  // same path the in-widget speed controls use. Only fires for explicit numeric
  // props, so a host that leaves them unset keeps the file/heuristic speed.
  useEffect(() => {
    if (!isLoaded) return;
    const ctrl = playerRef.current && playerRef.current.animationController;
    if (!ctrl) return;
    // Resolve a live change through the SAME path the load used: fold the speed
    // into a real millisecond interval against the footage's native rate and
    // leave the runtime's slider neutral. Calling setIdleSpeed(6.4) instead
    // would divide the already-folded interval a SECOND time — the 128 fps bug,
    // reintroduced the moment a host changed a prop after load — and it made
    // every legacy value land on the clamp ceiling while the load path plays
    // the footage as shot. Two different answers for the same number.
    const basis = playbackBasisRef.current;
    const applyLive = (speed, setSlider, durationKey) => {
      if (typeof speed !== 'number' || !(speed > 0)) return;
      if (!basis) {
        // No basis (a host driving an externally-created controller) — fall back
        // to the runtime's own setter, which is what we always did.
        if (setSlider) setSlider.call(ctrl, speed);
        return;
      }
      const resolved = resolveSpeed({ nativeFps: basis.nativeFps, speed, clamp: basis.clamp });
      const intervalMs = frameIntervalMs({
        nativeFps: basis.nativeFps,
        speed: resolved.speed,
        clamp: basis.clamp
      });
      if (ctrl.configState) ctrl.configState[durationKey] = intervalMs;
      if (setSlider) setSlider.call(ctrl, 1);
    };
    applyLive(idleSpeed, ctrl.setIdleSpeed, 'idle_frame_duration');
    applyLive(talkSpeed, ctrl.setTalkSpeed, 'talk_cycle_duration');
  }, [idleSpeed, talkSpeed, isLoaded]);

  const getMobileSize = () => {
    if (isMobile && isMinimized) {
      return { width: mobileMinimizedSize, height: mobileMinimizedSize };
    }
    if (isMinimized) {
      return { width: Math.floor(width / 2), height: Math.floor(height / 2) };
    }
    return { width, height };
  };

  const currentDimensions = getMobileSize();

  // Aplica estilos ao canvas corretos dependendo do estado minimizado
  // Quando minimizado: canvas em tamanho explícito centralizado (mostra o centro do avatar)
  // Quando maximizado: canvas preenche o container
  const enforceCanvasStyles = useCallback(() => {
    if (enforcingRef.current) return;
    const canvas = playerRef.current?.canvas;
    if (!canvas) return;
    enforcingRef.current = true;
    const s = canvas.style;
    if (isMinimized && cropMinimized) {
      // Classic cropped badge: canvas larger than the box, centered, and cropped
      // by the container's overflow — shows a zoomed center (rosto/corpo).
      const displayW = Math.floor(width / 2);
      const displayH = Math.floor(height / 2);
      s.setProperty('position', 'absolute', 'important');
      s.setProperty('top', '50%', 'important');
      s.setProperty('left', '50%', 'important');
      s.setProperty('transform', 'translate(-50%, -50%)', 'important');
      s.setProperty('width', displayW + 'px', 'important');
      s.setProperty('height', displayH + 'px', 'important');
      s.setProperty('object-fit', 'cover', 'important');
      s.setProperty('display', 'block', 'important');
      s.removeProperty('margin');
    } else if (isMinimized) {
      // No-crop minimized (default): the canvas FILLS the small box and the whole
      // avatar is letterboxed inside it (object-fit: contain). Filling the box —
      // instead of the oversized-canvas trick above — is what stops the
      // container's overflow from cropping a small badge (e.g. the 60px mobile
      // badge, whose box is far smaller than width/2).
      s.setProperty('position', 'absolute', 'important');
      s.setProperty('top', '0', 'important');
      s.setProperty('left', '0', 'important');
      s.setProperty('width', '100%', 'important');
      s.setProperty('height', '100%', 'important');
      s.setProperty('object-fit', 'contain', 'important');
      s.setProperty('display', 'block', 'important');
      s.removeProperty('transform');
      s.removeProperty('margin');
    } else {
      // Maximizado: preenche o container. Re-assert object-fit here too — the
      // player bundle rewrites the canvas style on its draw loop, and without
      // this a portrait avatar could lose 'contain' and get cropped.
      s.setProperty('position', 'absolute', 'important');
      s.setProperty('top', '0', 'important');
      s.setProperty('left', '0', 'important');
      s.setProperty('width', '100%', 'important');
      s.setProperty('height', '100%', 'important');
      s.setProperty('object-fit', fit, 'important');
      s.setProperty('display', 'block', 'important');
      s.removeProperty('transform');
      s.removeProperty('margin');
    }
    enforcingRef.current = false;
  }, [isMinimized, width, height, fit, cropMinimized]);

  useEffect(() => {
    enforceCanvasStyles();
  }, [isMinimized, width, height, preserveQuality, isMobile, mobileMinimizedSize, isLoaded, enforceCanvasStyles]);

  // MutationObserver: re-aplica styles se AniaPlayer sobrescrever durante o loop de animação
  useEffect(() => {
    if (!isLoaded || !playerRef.current?.canvas) return;

    const canvas = playerRef.current.canvas;

    // Injeta CSS !important via stylesheet para garantir precedência
    if (!styleTagRef.current) {
      const style = document.createElement('style');
      style.setAttribute('data-ania-canvas-fix', '1');
      style.textContent = '[data-ania-canvas] canvas { display: block !important; }';
      document.head.appendChild(style);
      styleTagRef.current = style;
    }

    // Marca o container com o atributo para o seletor CSS funcionar
    if (containerRef.current) {
      containerRef.current.setAttribute('data-ania-canvas', '1');
    }

    // MutationObserver para re-aplicar se o AniaPlayer alterar o style attribute
    if (canvasObserverRef.current) {
      canvasObserverRef.current.disconnect();
    }
    canvasObserverRef.current = new MutationObserver(() => {
      enforceCanvasStyles();
    });
    canvasObserverRef.current.observe(canvas, { attributes: true, attributeFilter: ['style', 'width', 'height'] });

    return () => {
      if (canvasObserverRef.current) {
        canvasObserverRef.current.disconnect();
        canvasObserverRef.current = null;
      }
    };
  }, [isLoaded, enforceCanvasStyles]);

  const toggleMinimize = () => {
    const newMinimizedState = !isMinimized;
    setIsMinimized(newMinimizedState);
    if (onToggleMinimize) {
      onToggleMinimize(newMinimizedState);
    }
  };
  const handleClose = () => {
    setIsVisible(false);
    if (canvasObserverRef.current) {
      canvasObserverRef.current.disconnect();
      canvasObserverRef.current = null;
    }
    if (styleTagRef.current && styleTagRef.current.parentNode) {
      styleTagRef.current.parentNode.removeChild(styleTagRef.current);
      styleTagRef.current = null;
    }
    if (playerRef.current) {
      if (playerRef.current.stop) {
        playerRef.current.stop();
      }
      playerRef.current = null;
    }
    if (onClose) {
      onClose();
    }
  };
  if (!isVisible) return null;
  const positionStyles = {
    "bottom-left": { bottom: '24px', left: '24px' },
    "bottom-right": { bottom: '24px', right: '24px' },
    "top-left": { top: '24px', left: '24px' },
    "top-right": { top: '24px', right: '24px' }
  };
  const SIZE_STEPS_3D = [1, 1.35, 1.7];
  const scale3D = avatar3D ? SIZE_STEPS_3D[sizeStep3D] || 1 : 1;
  const currentWidth = Math.round(currentDimensions.width * scale3D);
  const currentHeight = Math.round(currentDimensions.height * scale3D);
  // Clamped rather than trusted: a host passing 0, 300 or a string would
  // otherwise produce a stage that vanishes or swallows the page.
  const stageMaxVh = (() => {
    const n = Number(avatarMaxHeightVh);
    // 3D bust: a taller stage by default (the face is the point), growing with the P/M/G steps, but never more than 62% of the screen.
    if (avatar3D && !Number.isFinite(n)) return Math.min(62, Math.round(46 * scale3D));
    if (!Number.isFinite(n)) return 34;
    return Math.min(STAGE_MAX_VH_CEIL, Math.max(STAGE_MAX_VH_FLOOR, avatar3D ? n * scale3D : n));
  })();
  const currentTheme = THEMES[theme] || THEMES.dark;
  const isMobileMinimized = isMobile && isMinimized;
  // Ink of the minimize / maximize / close icons. They used to be hard-coded white, which on
  // `theme="light"` with the opaque card sat on a near-white button: 1.02:1 (axe, 2026-09-23).
  // The theme's own text colour passes the 3:1 of a non-text component on its own controlBg /
  // controlHover (light 17.5:1, dark unchanged white). A transparent stage keeps white, on the
  // dark translucent button it draws for itself.
  const controlIconColor = transparent ? "#fff" : currentTheme.textPrimary;

  const getContainerStyle = () => {
    // On a phone, an OPEN widget behaves like a bottom sheet: edge-to-edge
    // (small inset) regardless of the configured corner, so the chat gets the
    // full viewport width instead of a squeezed column pinned to one side.
    const isMobileSheet = isMobile && !isMinimized && !!children;
    const baseStyle = {
      position: inline ? 'relative' : 'fixed',
      transition: 'all 0.3s ease',
      // The widget must NOT inherit the host page's font (a serif host page
      // makes the chat look broken). Own stack, own base color.
      fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif",
      ...(!inline && !(dragPosition && isMinimized) ? positionStyles[position] : {}),
      // The bottom inset has to clear the home indicator / gesture bar, or the
      // input row sits underneath it on an iPhone.
      ...(isMobileSheet
        ? {
            left: '8px',
            right: '8px',
            bottom: 'calc(8px + env(safe-area-inset-bottom, 0px))',
            top: 'auto'
          }
        : {}),
      ...(isMobileMinimized ? {
        borderRadius: '9999px',
        overflow: 'hidden',
        boxShadow: '0 10px 15px -3px rgba(0,0,0,0.1), 0 4px 6px -4px rgba(0,0,0,0.1)'
      } : {}),
      width: isMobileSheet
        ? 'auto'
        : (isMinimized ? `${currentWidth}px` : `min(${currentWidth}px, calc(100dvw - 24px))`),
      height: children ? "auto" : `${currentHeight}px`,
      maxWidth: isMinimized ? undefined : "calc(100dvw - 24px)",
      // `dvh`: the dynamic viewport, which shrinks as the browser's own chrome
      // appears. `vh` is the LARGE viewport and counts space that is not there.
      // Both branches now subtract the same 24px — the old `-16` on the sheet
      // never had any effect anyway, because the inner card's own maxHeight
      // (`:1177`) is the tighter of the two and always won.
      maxHeight: isMobileMinimized ? "none" : "calc(100dvh - 24px)",
      pointerEvents: "auto",
      zIndex: alwaysOnTop ? 2147483647 : 9999,
      display: "flex",
      flexDirection: "column"
    };

    if (dragPosition && isMinimized) {
      return {
        ...baseStyle,
        left: `${dragPosition.x}px`,
        top: `${dragPosition.y}px`,
        transition: isDragging ? 'none' : 'all 0.3s ease',
        cursor: draggable ? (isDragging ? 'grabbing' : 'grab') : 'pointer',
        touchAction: 'none'
      };
    }

    if (isMinimized && draggable && !isMobile) {
      return {
        ...baseStyle,
        cursor: 'grab'
      };
    }

    return baseStyle;
  };

  const handleContainerClick = (e) => {
    if (isDragging || hasDraggedRef.current) {
      e.preventDefault();
      e.stopPropagation();
      setTimeout(() => { hasDraggedRef.current = false; }, 100);
      return;
    }
    if (minimizable) {
      toggleMinimize();
    }
  };

  const avatarNode = jsx(
    "div",
    {
      ref: outerContainerRef,
      style: getContainerStyle(),
      onTouchStart: isMinimized && draggable ? handleDragStart : undefined,
      onMouseDown: isMinimized && draggable ? handleDragStart : undefined,
      children: jsxs(
        "div",
        {
          style: {
            position: 'relative',
            width: '100%',
            display: "flex",
            flexDirection: "column",
            // The outer shell above already clamps to the viewport; matching it
            // here with a second, differently-written copy of the same number is
            // how the two drifted apart. Fill the parent instead.
            maxHeight: isMobileMinimized ? undefined : "calc(100dvh - 24px - env(safe-area-inset-bottom, 0px))",
            minHeight: 0,
            overflow: (!transparent || !isMobileMinimized) ? 'hidden' : undefined,
            ...(
              !transparent ? {
                background: currentTheme.background,
                borderRadius: isMobileMinimized ? '9999px' : '1rem',
                boxShadow: '0 25px 50px -12px rgba(0,0,0,0.25)',
                backdropFilter: isMobileMinimized ? 'none' : 'blur(12px)',
                WebkitBackdropFilter: isMobileMinimized ? 'none' : 'blur(12px)'
              } : {
                ...(isMobileMinimized ? { borderRadius: '9999px' } : {})
              }
            )
          },
          children: [
            !isMobileMinimized && ((minimizable) || (closable && !isMinimized)) && jsxs("div", { style: { position: 'absolute', top: '8px', right: '8px', zIndex: 10, display: 'flex', gap: '4px' }, children: [
              minimizable && isMinimized && jsx(
                "button",
                {
                  onClick: toggleMinimize,
                  style: {
                    backgroundColor: transparent ? "rgba(0,0,0,0.5)" : currentTheme.controlBg,
                    padding: '6px',
                    minWidth: '44px',
                    minHeight: '44px',
                    touchAction: 'manipulation',
                    borderRadius: '8px',
                    transition: 'background-color 0.15s',
                    backdropFilter: 'blur(4px)',
                    WebkitBackdropFilter: 'blur(4px)',
                    border: 'none',
                    cursor: 'pointer'
                  },
                  onMouseEnter: (e) => e.currentTarget.style.backgroundColor = transparent ? "rgba(0,0,0,0.7)" : currentTheme.controlHover,
                  onMouseLeave: (e) => e.currentTarget.style.backgroundColor = transparent ? "rgba(0,0,0,0.5)" : currentTheme.controlBg,
                  title: tr.t("avatar.title.maximize"),
                  children: jsx(Maximize2, { size: 14, style: { color: controlIconColor } })
                }
              ),
              avatar3D && !isMinimized && jsx(
                "button",
                {
                  type: "button", "data-testid": "size3d-button",
                  onClick: () => setSizeStep3D((s) => (s + 1) % 3),
                  style: {
                    backgroundColor: transparent ? "rgba(0,0,0,0.5)" : currentTheme.controlBg, padding: '6px', minWidth: '44px', minHeight: '44px',
                    touchAction: 'manipulation', borderRadius: '8px', backdropFilter: 'blur(4px)', border: 'none', cursor: 'pointer', color: controlIconColor, fontSize: '12px', fontWeight: 600
                  },
                  title: ["Aumentar o avatar", "Aumentar mais", "Voltar ao tamanho normal"][sizeStep3D],
                  "aria-label": ["Aumentar o avatar", "Aumentar mais", "Voltar ao tamanho normal"][sizeStep3D],
                  children: ["P", "M", "G"][sizeStep3D]
                }
              ),
              minimizable && !isMinimized && jsx(
                "button",
                {
                  onClick: toggleMinimize,
                  style: {
                    backgroundColor: transparent ? "rgba(0,0,0,0.5)" : currentTheme.controlBg,
                    padding: '6px',
                    minWidth: '44px',
                    minHeight: '44px',
                    touchAction: 'manipulation',
                    borderRadius: '8px',
                    transition: 'background-color 0.15s',
                    backdropFilter: 'blur(4px)',
                    WebkitBackdropFilter: 'blur(4px)',
                    border: 'none',
                    cursor: 'pointer'
                  },
                  onMouseEnter: (e) => e.currentTarget.style.backgroundColor = transparent ? "rgba(0,0,0,0.7)" : currentTheme.controlHover,
                  onMouseLeave: (e) => e.currentTarget.style.backgroundColor = transparent ? "rgba(0,0,0,0.5)" : currentTheme.controlBg,
                  title: tr.t("avatar.title.minimize"),
                  children: jsx(Minimize2, { size: 14, style: { color: controlIconColor } })
                }
              ),
              closable && !isMinimized && jsx(
                "button",
                {
                  onClick: handleClose,
                  style: {
                    backgroundColor: transparent ? "rgba(0,0,0,0.5)" : currentTheme.controlBg,
                    padding: '6px',
                    minWidth: '44px',
                    minHeight: '44px',
                    touchAction: 'manipulation',
                    borderRadius: '8px',
                    transition: 'background-color 0.15s',
                    backdropFilter: 'blur(4px)',
                    WebkitBackdropFilter: 'blur(4px)',
                    border: 'none',
                    cursor: 'pointer'
                  },
                  onMouseEnter: (e) => e.currentTarget.style.backgroundColor = "rgba(239, 68, 68, 0.7)",
                  onMouseLeave: (e) => e.currentTarget.style.backgroundColor = transparent ? "rgba(0,0,0,0.5)" : currentTheme.controlBg,
                  title: tr.t("avatar.title.close"),
                  children: jsx(X, { size: 14, style: { color: controlIconColor } })
                }
              )
            ] }),
            jsxs(
              "div",
              {
                ref: containerRef,
                tabIndex: avatar3D ? 0 : undefined,
                onPointerDown: avatar3D ? (event) => {
                  if (!event.target.closest('input,textarea,select,button,[contenteditable="true"]')) event.currentTarget.focus({ preventScroll: true });
                } : undefined,
                onKeyDown: undefined,
                style: {
                  width: isMobileMinimized ? `${currentWidth}px` : '100%',
                  // On a phone with the chat open, cap the avatar stage so the
                  // conversation (not the canvas) owns the screen.
                  //
                  // The cap alone was not enough. With `flexShrink: 0` the stage
                  // never gave up a pixel, and since the input bar, the flow
                  // region and the error toast were rigid too, the transcript
                  // was the only block that could yield — so it took the entire
                  // squeeze and collapsed. Measured at 478x826: stage 281px,
                  // transcript 168px. Letting the stage shrink is what gives the
                  // conversation room back; the min keeps the face recognisable.
                  //
                  // `dvh` rather than `vh`: on mobile `vh` resolves to the LARGE
                  // viewport, which includes the space behind the browser's URL
                  // bar. At 826px visible the page reports 950, and 34vh of the
                  // wrong number is how the input row ended up under the chrome.
                  //
                  // NOT gated on `isMobile`. That was the mistake in the first
                  // pass: `isMobile` asks about viewport WIDTH, and the thing
                  // that runs out here is HEIGHT. Reported from a desktop
                  // browser at 100% zoom on a ~930px-tall window: a fixed 400px
                  // stage is 43% of the screen, nothing below it can shrink, and
                  // the chat is unusable — the user had to drop the browser to
                  // 50% zoom to work with it. At 50% the viewport reports ~1860
                  // and the same 400px is 21%, which is why it looked like a
                  // zoom bug. A short desktop window has a phone's problem.
                  //
                  // `min()` makes this safe on a tall window: 34dvh there is
                  // larger than the requested height, so the requested height
                  // wins and nothing changes. The cap only ever bites when the
                  // viewport is genuinely too short for the size asked for.
                  ...((!isMinimized && children)
                    ? {
                        flex: "0 1 auto",
                        height: `min(${currentHeight}px, ${stageMaxVh}dvh)`,
                        maxHeight: `min(${currentHeight}px, ${stageMaxVh}dvh)`,
                        minHeight: `min(160px, ${Math.round(stageMaxVh * 0.6)}dvh, ${currentHeight}px)`
                      }
                    : { height: `${currentHeight}px`, flexShrink: 0 }),
                  maxWidth: "100%",
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  cursor: minimizable && !isDragging ? 'pointer' : undefined,
                  background: transparent ? "transparent" : "rgba(0,0,0,0.1)",
                  borderRadius: isMobileMinimized ? '9999px' : undefined,
                  position: "relative",
                  overflow: "hidden"
                },
                onClick: avatar3D && !isMinimized ? undefined : handleContainerClick,
                title: avatar3D && !isMinimized ? "3D · 1–9 / Esc" : minimizable ? (isMinimized ? tr.t("avatar.title.clickToMaximize") : tr.t("avatar.title.clickToMinimize")) : undefined,
                children: [
                  // The label used to pulse its OWN opacity (1 → 0.5): ink at half opacity on a
                  // light page measured ~3.4:1 in production (axe, diatech.solutions, 2026-09-23),
                  // and the host page behind a transparent stage is unknown to the lib anyway. So
                  // the text is always fully opaque on its own pill, whose colours pass AA over
                  // ANY backdrop (worst case ≥ 14:1), and only a decorative dot pulses.
                  !isLoaded && !error && jsxs(
                    "div",
                    {
                      role: "status",
                      "aria-live": "polite",
                      style: {
                        color: LOADING_PILL[theme === 'light' ? 'light' : 'dark'].fg,
                        background: LOADING_PILL[theme === 'light' ? 'light' : 'dark'].bg,
                        position: "relative",
                        zIndex: 1,
                        fontSize: '0.875rem',
                        lineHeight: 1.3,
                        padding: '4px 12px',
                        borderRadius: '9999px',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '8px'
                      },
                      children: [
                        jsx("span", {
                          className: "ania-loading-dot",
                          "aria-hidden": "true",
                          style: {
                            width: '6px',
                            height: '6px',
                            borderRadius: '50%',
                            background: 'currentColor',
                            flexShrink: 0,
                            animation: 'ania-pulse 2s cubic-bezier(0.4, 0, 0.6, 1) infinite'
                          }
                        }, "dot"),
                        jsx("span", { children: tr.t("avatar.loading") }, "label")
                      ]
                    }
                  ),
                  error && jsx("div", { style: { color: '#f87171', fontSize: '0.75rem', padding: '8px', textAlign: 'center', position: "relative", zIndex: 1 }, children: error }),
                  // Webcam mirror (opt-in): loaded only for 3D avatars whose host asked for it; MediaPipe loads only when the visitor presses "Ligar câmera".
                  avatar3D && enableCamera3D && isLoaded && !isMinimized && CameraControl3D && jsx(CameraControl3D, { getPlayer: () => playerRef.current, position: cameraControlPosition, holds: armHolds3D, bodyTracking: bodyTracking3D }, "camera3d")
                ]
              }
            ),
            children && !isMinimized && jsx("div", { style: { width: '100%', flex: "1 1 auto", minHeight: 0, overflow: "hidden", display: "flex", flexDirection: "column" }, children })
          ]
        }
      )
    }
  );

  // Modo embutido: renderiza no fluxo do pai, sem portal nem position fixed.
  if (inline) {
    return avatarNode;
  }
  // Usa portal para renderizar diretamente no body, evitando qualquer stacking context pai
  if (typeof document !== 'undefined' && document.body) {
    return createPortal(avatarNode, document.body);
  }
  return avatarNode;
});

AniaAvatarPlayer.displayName = 'AniaAvatarPlayer';

/**
 * Chave geral (`disabled`): com `disabled` o componente não monta NADA — nada de
 * fetch do `.ania`, decrypt, canvas ou portal. O host mantém o JSX no lugar e
 * vira um único prop (ex.: enquanto troca o arquivo `.ania`) em vez de comentar
 * o bloco inteiro.
 *
 * O guard vive neste wrapper, e não dentro do player, porque um `return null`
 * depois dos hooks ainda pagaria download/decrypt do avatar — e um early return
 * antes deles quebraria as regras de hooks.
 */
export const AniaAvatar = forwardRef(({ disabled = false, ...props }, ref) =>
  disabled ? null : jsx(AniaAvatarPlayer, { ...props, ref })
);

AniaAvatar.displayName = 'AniaAvatar';
