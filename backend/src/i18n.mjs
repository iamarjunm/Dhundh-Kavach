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

// Fine steps where precision matters, coarser further out. Five buckets meant
// a hazard at 155 m was announced as "three hundred metres" - 145 m out, which
// is six seconds of driving at 80 km/h, and actively misleading.
// Worst error is now 25 m under 300 m, 50 m beyond it.
export const DISTANCE_BUCKETS = [50, 100, 150, 200, 250, 300, 400, 500, 600, 700, 800, 900, 1000];

// At or below this the driver has little time, so the wording is cut to the
// distance and the instruction. Nothing else fits in the seconds available.
export const TERSE_AT_OR_BELOW = 150;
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
      1000: 'एक किलोमीटर आगे', 900: 'नौ सौ मीटर आगे', 800: 'आठ सौ मीटर आगे',
      700: 'सात सौ मीटर आगे', 600: 'छह सौ मीटर आगे', 500: 'पाँच सौ मीटर आगे',
      400: 'चार सौ मीटर आगे', 300: 'तीन सौ मीटर आगे', 250: 'ढाई सौ मीटर आगे',
      200: 'दो सौ मीटर आगे', 150: 'डेढ़ सौ मीटर', 100: 'सौ मीटर', 50: 'पचास मीटर'
    },
    line: {
      brake:   d => `${d} खतरा, धीरे करें`,
      crash:   d => `${d} दुर्घटना, धीरे करें और लेन न बदलें`,
      stopped: d => `${d} खड़ा वाहन, धीरे करें`,
      manual:  d => `${d} खतरे की सूचना, सावधान रहें`
    },
    generic: 'आगे खतरा, सावधान रहें',
    genericClose: 'खतरा बहुत पास, सावधान',
    // Close range: distance, then the instruction. Nothing else.
    terse: {
      brake:   d => `${d}, धीमी करें`,
      crash:   d => `${d}, दुर्घटना, धीमी करें`,
      stopped: d => `${d}, खड़ा वाहन, धीमी करें`,
      manual:  d => `${d}, खतरा, सावधान`
    },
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
      1000: 'one kilometre ahead', 900: 'nine hundred metres ahead',
      800: 'eight hundred metres ahead', 700: 'seven hundred metres ahead',
      600: 'six hundred metres ahead', 500: 'five hundred metres ahead',
      400: 'four hundred metres ahead', 300: 'three hundred metres ahead',
      250: 'two hundred and fifty metres ahead', 200: 'two hundred metres ahead',
      150: 'one fifty metres', 100: 'one hundred metres', 50: 'fifty metres'
    },
    line: {
      brake:   d => `Hazard ${d}, slow down`,
      crash:   d => `Accident ${d}, slow down and stay in lane`,
      stopped: d => `Stopped vehicle ${d}, slow down`,
      manual:  d => `Hazard reported ${d}, stay alert`
    },
    generic: 'Hazard ahead, stay alert',
    genericClose: 'Hazard very close, stay alert',
    terse: {
      brake:   d => `${d}, slow down`,
      crash:   d => `${d}, accident, slow down`,
      stopped: d => `${d}, stopped vehicle, slow down`,
      manual:  d => `${d}, hazard, stay alert`
    },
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

/**
 * The spoken line for one clip.
 * Close in, the driver has seconds, so the wording drops to the distance and
 * the instruction. Further out there is room for context.
 */
export function phraseFor(lang, family, bucket) {
  const L = LANGUAGES[lang];
  if (!L) return null;
  const d = L.distance[bucket];
  if (d == null) return L.urgent[family];
  return bucket <= TERSE_AT_OR_BELOW ? L.terse[family](d) : L.line[family](d);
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
