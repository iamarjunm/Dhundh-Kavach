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

// How hard to ask, by how much room is left. A single mild instruction at
// every distance was the real flaw: "slow down" is right at 900 m and far too
// weak at 50 m, where only maximum in-lane braking will do anything.
//
// Below this, there is not enough time to say why before the driver arrives.
// At 50 m and 85 km/h the hazard is 2.1 seconds away and the cause clause
// alone takes longer than that, so distance and action are all that fit.
export const CAUSE_DROPPED_AT_OR_BELOW = 100;

/** Which rung of the instruction ladder a distance earns. */
export function actionFor(bucket) {
  if (bucket <= 50) return 'critical';
  if (bucket <= 100) return 'full';
  if (bucket <= 250) return 'hard';
  if (bucket <= 500) return 'now';
  return 'ease';
}

export const FAMILIES = ['brake', 'crash', 'stopped', 'manual'];
// Distance-free clips, used when the family or the distance is not known.
// GENERIC is the true last resort: it is always present in every language, so
// the phone can never be left with nothing to play.
export const GENERIC = ['generic', 'generic_close'];

// Every line is distance, then what to do, then why. If the driver catches
// only the first half they still have something they can act on; the cause is
// the least urgent part and goes last.
export const LANGUAGES = {
  hi: {
    name: 'हिंदी',
    nameEn: 'Hindi',
    source: 'polly',
    voice: { VoiceId: 'Kajal', LanguageCode: 'hi-IN', Engine: 'neural' },
    distance: {
      1000: 'एक किलोमीटर', 900: 'नौ सौ मीटर', 800: 'आठ सौ मीटर',
      700: 'सात सौ मीटर', 600: 'छह सौ मीटर', 500: 'पाँच सौ मीटर',
      400: 'चार सौ मीटर', 300: 'तीन सौ मीटर', 250: 'ढाई सौ मीटर',
      200: 'दो सौ मीटर', 150: 'डेढ़ सौ मीटर', 100: 'सौ मीटर', 50: 'पचास मीटर'
    },
    action: {
      ease:     'गति कम करें',
      now:      'अभी गति कम करें',
      hard:     'तेज़ी से गति कम करें, लेन में रहें',
      full:     'ज़ोर से ब्रेक, लेन में रहें',
      critical: 'ब्रेक'
    },
    cause: {
      brake:   'आगे गाड़ियाँ धीमी हैं',
      crash:   'आगे दुर्घटना',
      stopped: 'आगे खड़ा वाहन',
      manual:  'आगे खतरे की सूचना'
    },
    generic: 'आगे खतरा, सावधान रहें',
    genericClose: 'ज़ोर से ब्रेक, खतरा बहुत पास',
    urgent: {
      brake:   'ज़ोर से ब्रेक, आगे गाड़ियाँ धीमी हैं',
      crash:   'ज़ोर से ब्रेक, आगे दुर्घटना',
      stopped: 'ज़ोर से ब्रेक, आगे खड़ा वाहन',
      manual:  'ज़ोर से ब्रेक, आगे खतरा'
    }
  },

  en: {
    name: 'English',
    nameEn: 'English',
    source: 'polly',
    voice: { VoiceId: 'Kajal', LanguageCode: 'en-IN', Engine: 'neural' },
    distance: {
      1000: 'One kilometre', 900: 'Nine hundred metres',
      800: 'Eight hundred metres', 700: 'Seven hundred metres',
      600: 'Six hundred metres', 500: 'Five hundred metres',
      400: 'Four hundred metres', 300: 'Three hundred metres',
      250: 'Two fifty metres', 200: 'Two hundred metres',
      150: 'One fifty metres', 100: 'One hundred metres', 50: 'Fifty metres'
    },
    action: {
      ease:     'reduce speed',
      now:      'reduce speed now',
      hard:     'slow down hard, stay in lane',
      full:     'brake firmly, stay in lane',
      critical: 'brake'
    },
    cause: {
      brake:   'traffic slowing ahead',
      crash:   'accident ahead',
      stopped: 'stopped vehicle ahead',
      manual:  'hazard reported ahead'
    },
    generic: 'Hazard ahead, stay alert',
    genericClose: 'Brake firmly, hazard very close',
    urgent: {
      brake:   'Brake firmly, traffic slowing ahead',
      crash:   'Brake firmly, accident ahead',
      stopped: 'Brake firmly, stopped vehicle ahead',
      manual:  'Brake firmly, hazard ahead'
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
  const parts = clausesFor(lang, family, bucket);
  return parts ? parts.join(', ') : null;
}

/**
 * The caption for a clip key, in that listener's language. The clip was
 * synthesised from this exact string, so a screen showing it can never
 * disagree with the audio playing over it.
 */
export function textForKey(lang, key) {
  const L = LANGUAGES[lang];
  if (!L || typeof key !== 'string') return null;
  if (key === 'hz_generic') return L.generic;
  if (key === 'hz_generic_close') return L.genericClose;
  const m = /^hz_([a-z]+)_(\d+)$/.exec(key);
  if (!m) return null;
  return phraseFor(lang, m[1], Number(m[2]));
}

/**
 * How fast to speak, by how little room is left.
 * A warning at a kilometre should sound unhurried; one at fifty metres should
 * not. This also buys back time at close range, where the clip has to finish
 * before the driver arrives.
 */
export function rateFor(bucket) {
  if (bucket <= 100) return '112%';
  if (bucket <= 250) return '108%';
  if (bucket <= 500) return '104%';
  return '100%';
}

/**
 * The line split into the clauses the voice should pause between: distance,
 * what to do, and why. Used to build SSML; `phraseFor` joins the same pieces
 * for the caption.
 */
export function clausesFor(lang, family, bucket) {
  const L = LANGUAGES[lang];
  if (!L) return null;
  const d = L.distance[bucket];
  const a = L.action[actionFor(bucket)];
  const c = L.cause[family];
  if (d == null || !a || !c) {
    const u = L.urgent[family] ?? L.generic;
    return u ? [u] : null;
  }
  return bucket <= CAUSE_DROPPED_AT_OR_BELOW ? [d, a] : [d, a, c];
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
