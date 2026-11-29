// Speech follows the page language.
//
// The widget's UI strings have always followed `locale`, but the voice did not:
// `ttsLang`/`sttLang` defaulted to pt-BR on their own, and the on-device neural
// voices ship a single Portuguese model. An English page therefore got English
// buttons and a Portuguese voice reading English text. These helpers are the one
// place that decides what the avatar speaks with, for a given locale.

const SPEECH_TAGS = { pt: 'pt-BR', en: 'en-US', es: 'es-ES', fr: 'fr-FR', de: 'de-DE', it: 'it-IT' };

// Providers whose model only speaks one language. Cloud providers are not listed:
// they take the language per request.
const SINGLE_LANGUAGE_PROVIDERS = new Set(['piper', 'robsvoice']);

const baseOf = (tag) => String(tag || '').split(/[-_]/)[0].toLowerCase();

/** True when two BCP-47 tags share a base language ('en' and 'en-US'). */
export function sameLanguage(a, b) {
  return !!a && !!b && baseOf(a) === baseOf(b);
}

/** A full speech tag for a locale: 'en' → 'en-US', 'pt-BR' → 'pt-BR'. */
export function speechLangFor(locale) {
  if (!locale) return 'pt-BR';
  const tag = String(locale);
  return tag.includes('-') ? tag : SPEECH_TAGS[baseOf(tag)] || tag;
}

/** The entry of a `{ locale: value }` map that fits `locale`, or undefined. */
export function pickByLocale(map, locale) {
  if (!map || !locale) return undefined;
  if (map[locale] !== undefined) return map[locale];
  const key = Object.keys(map).find((k) => sameLanguage(k, locale));
  return key === undefined ? undefined : map[key];
}

// Piper voices are named after their language: pt_BR-nanda-medium.onnx.
function modelLanguage(modelUrl) {
  const match = /(?:^|\/)([a-z]{2})_[A-Z]{2}[-.]/.exec(String(modelUrl || ''));
  return match ? match[1] : null;
}

/**
 * Decide the provider and Piper model for a locale. A single-language model never
 * reads a language it does not speak: with no voice for the locale, the avatar
 * falls back to the browser voice, which does.
 */
export function resolveVoice({
  locale,
  ttsProvider = 'browser',
  piperModelUrl = null,
  piperModelConfigUrl = null,
  piperModelLang = null,
  piperVoices = null,
  robsVoiceLang = 'pt-BR',
}) {
  const keep = { ttsProvider, piperModelUrl, piperModelConfigUrl };
  if (!SINGLE_LANGUAGE_PROVIDERS.has(ttsProvider)) return keep;

  if (ttsProvider === 'piper') {
    const voice = pickByLocale(piperVoices, locale);
    if (voice && voice.modelUrl) {
      return {
        ttsProvider,
        piperModelUrl: voice.modelUrl,
        piperModelConfigUrl: voice.configUrl || null,
      };
    }
    const modelLang = piperModelLang || modelLanguage(piperModelUrl) || 'pt-BR';
    if (sameLanguage(modelLang, locale)) return keep;
  } else if (sameLanguage(robsVoiceLang, locale)) {
    return keep;
  }
  return { ...keep, ttsProvider: 'browser' };
}

/**
 * Translator for flow text. A flow may carry `i18n: { en: { "<source text>":
 * "<translation>" } }`; anything without an entry goes through the widget's own
 * translator, so a partial table degrades to the source language.
 */
export function flowTranslator(flow, locale, translate) {
  const table = pickByLocale(flow && flow.i18n, locale);
  return (text, vars) => {
    if (table && typeof text === 'string' && table[text] != null) return table[text];
    return typeof translate === 'function' ? translate(text, vars) : text;
  };
}
