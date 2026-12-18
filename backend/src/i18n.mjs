// Language registry. Shared by the build-time clip generator and the runtime,
// so the two can never disagree about which languages exist.
//
// Adding a language = one entry here + regenerate clips. No code changes.
//
// Polly reality check (aws polly describe-voices, ap-southeast-2):
//   - Indian English  : Kajal, Arjun, Kiara (neural/generative), Raveena, Aditi
//   - Hindi           : via the BILINGUAL voices Kajal and Aditi, by passing
//                       LanguageCode hi-IN
//   - Punjabi, Tamil, Telugu, Bengali, Marathi, Gujarati, Kannada, Malayalam:
//                       NOT AVAILABLE in Polly at all.
// For those, the options are the device's own speechSynthesis voices or
// pre-recorded human audio. Either drops in here as `source: 'recorded'`.

export const DISTANCE_BUCKETS = [1000, 700, 500, 300, 150];
export const FAMILIES = ['brake', 'crash', 'stopped', 'manual'];
// Distance-free clips, used when the family or the distance is not known.
// GENERIC is the true last resort: it is always present in every language, so
// the phone can never be left with nothing to play.
export const GENERIC = ['generic', 'generic_close'];

export const LANGUAGES = {
  hi: {
    name: 'हिंदी',
    nameEn: 'Hindi',
    source: 'polly',
    voice: { VoiceId: 'Kajal', LanguageCode: 'hi-IN', Engine: 'neural' },
    distance: {
      1000: 'एक किलोमीटर आगे', 700: 'सात सौ मीटर आगे', 500: 'पाँच सौ मीटर आगे',
      300: 'तीन सौ मीटर आगे', 150: null
    },
    line: {
      brake:   d => `${d} खतरा, धीरे करें`,
      crash:   d => `${d} दुर्घटना, धीरे करें और लेन न बदलें`,
      stopped: d => `${d} खड़ा वाहन, धीरे करें`,
      manual:  d => `${d} खतरे की सूचना, सावधान रहें`
    },
    generic: 'आगे खतरा, सावधान रहें',
    genericClose: 'खतरा बहुत पास, सावधान',
    urgent: {
      brake:   'खतरा बहुत पास, अभी धीमी करें',
      crash:   'दुर्घटना बहुत पास, अभी धीमी करें',
      stopped: 'खड़ा वाहन बहुत पास, अभी धीमी करें',
      manual:  'खतरा बहुत पास, सावधान'
    }
  },

  en: {
    name: 'English',
    nameEn: 'English',
    source: 'polly',
    voice: { VoiceId: 'Kajal', LanguageCode: 'en-IN', Engine: 'neural' },
    distance: {
      1000: 'one kilometre ahead', 700: 'seven hundred metres ahead',
      500: 'five hundred metres ahead', 300: 'three hundred metres ahead', 150: null
    },
    line: {
      brake:   d => `Hazard ${d}, slow down`,
      crash:   d => `Accident ${d}, slow down and stay in lane`,
      stopped: d => `Stopped vehicle ${d}, slow down`,
      manual:  d => `Hazard reported ${d}, stay alert`
    },
    generic: 'Hazard ahead, stay alert',
    genericClose: 'Hazard very close, stay alert',
    urgent: {
      brake:   'Hazard very close, slow down now',
      crash:   'Accident very close, slow down now',
      stopped: 'Stopped vehicle very close, slow down now',
      manual:  'Hazard very close, stay alert'
    }
  }
};

export const DEFAULT_LANG = 'en';
export const SUPPORTED = Object.keys(LANGUAGES);

/** The language to actually use, falling back rather than failing. */
export function resolveLang(requested) {
  return SUPPORTED.includes(requested) ? requested : DEFAULT_LANG;
}

/** The spoken line for one clip. Null distance means the urgent wording. */
export function phraseFor(lang, family, bucket) {
  const L = LANGUAGES[lang];
  if (!L) return null;
  const d = L.distance[bucket];
  return d == null ? L.urgent[family] : L.line[family](d);
}

export function clipKey(family, bucket) {
  return `hz_${family}_${bucket}`;
}

/** Every clip key that exists for a language. The runtime checks against this. */
export function allKeys() {
  const keys = [];
  for (const f of FAMILIES) for (const b of DISTANCE_BUCKETS) keys.push(clipKey(f, b));
  for (const g of GENERIC) keys.push(`hz_${g}`);
  return keys;
}

export const KEY_SET = new Set(allKeys());

/** Where the frontend will find the audio for a given language. */
export function clipPath(lang, key) {
  return `/voice/${lang}/${key}.mp3`;
}
