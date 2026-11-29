// Componentes principais
export { AniaAvatar } from './components/AniaAvatar.jsx';
export { AvatarChatbot } from './components/AvatarChatbot.jsx';

// Configurator — developer-facing live config UI for <AvatarChatbot>.
// Optional to import; tree-shakeable (consumers who never reference it pay
// nothing). Exports the pure JSX/JSON serializers alongside the component.
export {
  AvatarConfigurator,
  configuratorToJSX,
  configuratorToJSON,
  configuratorExportProps,
  CONFIGURATOR_SECTIONS
} from './components/AvatarConfigurator.jsx';

// Hooks públicos
export { useAniaAvatarRef } from './hooks/useAniaAvatarRef.js';
export { useTTSDetection } from './hooks/useTTSDetection.js';
export { useSpeechRecognition } from './hooks/useSpeechRecognition.js';
export { useChatbot } from './hooks/useChatbot.js';
export { useFlowEngine } from './hooks/useFlowEngine.js';
export { useLipSync } from './hooks/useLipSync.js';
export { useActionFrames } from './hooks/useActionFrames.js';
export { usePlugins } from './hooks/usePlugins.js';
export { useWakeWord } from './hooks/useWakeWord.js';

// Services
export { checkPiperStatus, initPiper, preloadPiper, disposePiper, piperSynthesize, getPiperStatus } from './services/piper-tts.js';
export {
  fetchLipSyncConfig,
  fetchLipSyncConfigById,
  fetchBestLipSyncConfig,
  listLipSyncConfigs,
  parseLipSyncConfig,
  scoreLipSyncConfig,
  computeContentHash,
  buildOpennessMap,
  DEFAULT_LIP_SYNC_SERVER_URL
} from './services/lip-sync-api.js';
// Lip sync DSP + frame animator. Exported so the player runtime bundle and the
// non-React wrappers (vue/svelte/angular/wc) share ONE implementation of the
// algorithm instead of each re-porting it from the desktop player.
export { LipSyncDsp, LipAnimator, findClosedFrame } from './lip-sync/index.js';
export { WakeWordEngine, getWakeWordEngine, isWakeWordSupported, probeWakeBundle, WakeModelMissingError } from './services/wake-word.js';

// Plugin architecture
export { PluginRegistry, getDefaultRegistry } from './plugins/plugin-registry.js';
export { PLUGIN_KINDS, validatePlugin } from './plugins/plugin-types.js';
export {
  BUILTIN_PLUGINS,
  registerBuiltins,
  TTS_PROVIDER_TO_PLUGIN,
  STT_PROVIDER_TO_PLUGIN,
  ttsBrowserPlugin,
  ttsTiktokPlugin,
  ttsElevenLabsPlugin,
  ttsGooglePlugin,
  ttsAzurePlugin,
  ttsPiperPlugin,
  sttBrowserPlugin,
  sttGooglePlugin,
  actionAudioPlugin
} from './plugins/builtins.js';

// i18n — built-in locale table (greetings/waiting/UI strings) for the
// avatar + chatbot. Lets a consumer pick a locale or override strings without
// pulling in a heavy i18n runtime.
export {
  getString,
  getStringList,
  createTranslator,
  availableLocales,
  hasLocale,
  DEFAULT_LOCALE,
  FALLBACK_LOCALE
} from './i18n/index.js';

// Utilities
export { getDeviceId, resetDeviceId, DEVICE_ID_KEY } from './utils/device-id.js';
export { stripMarkdown } from './utils/strip-markdown.js';
export { parseHotkey, matchesHotkey } from './utils/hotkey-parser.js';
export { playActionAudio } from './utils/action-renderer.js';
export { executeCommand, parseCommandLine, installPostMessageControl, COMMAND_LIST } from './utils/commands.js';

// NO-AI flow engine — the pure reducer + helpers behind useFlowEngine. Exposed
// so hosts can drive / test the flow logic headlessly (no React, no TTS).
export { flowReducer, initialState as flowInitialState, getNode as flowGetNode, resolvePrompt as flowResolvePrompt, visibleOptions as flowVisibleOptions, nodeInput as flowNodeInput, validateInput as flowValidateInput, interpolate as flowInterpolate } from './hooks/flow-reducer.js';

// Compatibilidade do arquivo .ania — só avatares MARKETPLACE tocam no browser.
// `inspectAvatarFrames` deixa o host checar isso ANTES de montar o widget
// (ex.: validar um upload no painel), com o mesmo teste que <AniaAvatar> aplica.
export { inspectAvatarFrames, isPlainMarketAnia, decryptAniaFile } from './utils/crypto.js';

// Utilitarios de cache
export {
  getCachedAvatar,
  setCachedAvatar,
  deleteCachedAvatar,
  clearAvatarCache,
  getCacheStats
} from './utils/avatar-cache.js';

// Ready-made <AvatarChatbot> starting points (spread `.config` onto the widget
// or into <AvatarConfigurator defaultValue={...}>).
export { CHATBOT_TEMPLATES, CHATBOT_TEMPLATE_BY_ID } from './data/chatbot-templates.js';
// Hosts can safely detect inbox support before switching their backend endpoint.
export const HUMAN_INBOX_PROTOCOL = 1;
