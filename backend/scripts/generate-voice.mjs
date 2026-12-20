#!/usr/bin/env node
// Generates every voice clip once, at build time. Polly is never called on the
// warning path: a round trip there would cost more than the whole latency budget.
//
//   node scripts/generate-voice.mjs --out ../voice [--lang hi,en] [--force]
//
// Languages, voices and wording all come from src/i18n.mjs, which the runtime
// also reads, so the clips and the server can never disagree.

import { PollyClient, SynthesizeSpeechCommand } from '@aws-sdk/client-polly';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { LANGUAGES, DISTANCE_BUCKETS, FAMILIES, GENERIC, phraseFor, clausesFor,
         rateFor, clipKey, clipPath } from '../src/i18n.mjs';
import lame from '@breezystack/lamejs';

const arg = (flag, fallback) => {
  const i = process.argv.indexOf(flag);
  return i === -1 ? fallback : process.argv[i + 1];
};
const OUT    = arg('--out', 'voice');
const FORCE  = process.argv.includes('--force');
const REGION = process.env.AWS_REGION || 'ap-southeast-2';
const LANGS  = arg('--lang', Object.keys(LANGUAGES).join(',')).split(',');

const polly = new PollyClient({ region: REGION });

// Polly returns PCM at 8 or 16 kHz only. 16 kHz is wideband speech: it carries
// everything up to 8 kHz, which is all of what makes speech intelligible, and
// taking PCM is what makes the measuring and levelling below possible at all.
const SAMPLE_RATE = 16000;
const BITRATE_KBPS = 48;       // mono speech at 16 kHz; transparent at this rate
const PEAK_TARGET = 0.89;      // -1 dBFS, leaving room for decoder overshoot
const SILENCE = 0.004;         // below this is room tone, not speech
const PAD_MS = 40;             // keep a little air either side of the words

/**
 * SSML for one line. The clauses are spoken with a short pause between them,
 * and the whole line is delivered faster the less room the driver has.
 * `emphasis` is not supported by the neural engine, and `volume` is capped
 * well below what an in-car alert needs, so loudness is handled below instead.
 */
function ssmlFor(clauses, rate) {
  const body = clauses.map(escapeSsml).join('<break time="130ms"/>');
  return `<speak><prosody rate="${rate}">${body}</prosody></speak>`;
}

const escapeSsml = t => String(t)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Raw 16-bit PCM from Polly, so the audio can be measured before encoding. */
async function synthPcm(text, type, voice) {
  const r = await polly.send(new SynthesizeSpeechCommand({
    Text: text, OutputFormat: 'pcm', SampleRate: String(SAMPLE_RATE),
    TextType: type, ...voice
  }));
  const raw = Buffer.from(await r.AudioStream.transformToByteArray());
  const pcm = new Int16Array(raw.length >> 1);
  for (let i = 0; i < pcm.length; i++) pcm[i] = raw.readInt16LE(i * 2);
  return pcm;
}

/**
 * Trim the silence Polly leaves at either end, then bring every clip to the
 * same peak. Unnormalised output sat around -9 dBFS with a 3 dB spread between
 * clips, which in a cabin at 85 km/h is the difference between an alert the
 * driver hears and one they do not.
 */
function normalise(pcm) {
  let first = 0, last = pcm.length - 1;
  while (first < pcm.length && Math.abs(pcm[first]) / 32768 < SILENCE) first++;
  while (last > first && Math.abs(pcm[last]) / 32768 < SILENCE) last--;
  if (first >= last) return { pcm, gainDb: 0, peakDb: -Infinity };

  const pad = Math.round((PAD_MS / 1000) * SAMPLE_RATE);
  first = Math.max(0, first - pad);
  last = Math.min(pcm.length - 1, last + pad);
  const cut = pcm.subarray(first, last + 1);

  let peak = 0;
  for (const v of cut) peak = Math.max(peak, Math.abs(v) / 32768);
  const gain = peak > 0 ? PEAK_TARGET / peak : 1;

  const out = new Int16Array(cut.length);
  for (let i = 0; i < cut.length; i++) {
    // Clamp rather than wrap: a wrapped sample is a loud click.
    out[i] = Math.max(-32768, Math.min(32767, Math.round(cut[i] * gain)));
  }
  return { pcm: out, gainDb: 20 * Math.log10(gain), peakDb: 20 * Math.log10(peak) };
}

function encodeMp3(pcm) {
  const enc = new lame.Mp3Encoder(1, SAMPLE_RATE, BITRATE_KBPS);
  const chunks = [];
  const BLOCK = 1152;
  for (let i = 0; i < pcm.length; i += BLOCK) {
    const buf = enc.encodeBuffer(pcm.subarray(i, Math.min(i + BLOCK, pcm.length)));
    if (buf.length) chunks.push(Buffer.from(buf));
  }
  const tail = enc.flush();
  if (tail.length) chunks.push(Buffer.from(tail));
  return Buffer.concat(chunks);
}

/** Seconds of audio, from the sample count rather than a bitrate guess. */
const durationOf = pcm => pcm.length / SAMPLE_RATE;

async function existing(path) {
  try { return await readFile(path); } catch { return null; }
}

const main = async () => {
  const manifest = { generatedAt: new Date().toISOString(), region: REGION, languages: {}, clips: [] };
  let made = 0, skipped = 0, bytes = 0, chars = 0;

  for (const lang of LANGS) {
    const L = LANGUAGES[lang];
    if (!L) { console.error(`unknown language "${lang}", skipping`); continue; }
    if (L.source !== 'polly') {
      console.log(`${lang}: source is "${L.source}", not Polly. Supply the audio by hand.`);
      continue;
    }
    await mkdir(join(OUT, lang), { recursive: true });
    manifest.languages[lang] = { name: L.name, nameEn: L.nameEn, voice: L.voice.VoiceId };
    console.log(`\n${lang}  (${L.nameEn}, voice ${L.voice.VoiceId}, ${L.voice.Engine})`);

    // Distance-free fallbacks first: these must always exist.
    const jobs = [
      ...GENERIC.map(g => ({
        key: `hz_${g}`,
        clauses: [g === 'generic' ? L.generic : L.genericClose],
        rate: g === 'generic' ? '104%' : '112%',
        bucket: null
      })),
      ...FAMILIES.flatMap(family => DISTANCE_BUCKETS.map(bucket => ({
        key: clipKey(family, bucket),
        clauses: clausesFor(lang, family, bucket),
        rate: rateFor(bucket),
        bucket
      })))
    ];

    {
      for (const { key, clauses, rate, bucket } of jobs) {
        const path = join(OUT, lang, `${key}.mp3`);
        const text = clauses.join(', ');
        const ssml = ssmlFor(clauses, rate);

        // Regenerating identical audio costs Polly characters for nothing.
        let audio = FORCE ? null : await existing(path);
        let seconds = null, gainDb = null;
        if (audio) { skipped++; }
        else {
          const raw = await synthPcm(ssml, 'ssml', L.voice);
          const n = normalise(raw);
          seconds = durationOf(n.pcm);
          gainDb = n.gainDb;
          audio = encodeMp3(n.pcm);
          made++; chars += ssml.length;
        }

        await writeFile(path, audio);
        manifest.clips.push({
          key, lang, text, bucket, rate, path: clipPath(lang, key),
          seconds: seconds == null ? null : Number(seconds.toFixed(3)),
          gainDb: gainDb == null ? null : Number(gainDb.toFixed(1)),
          bytes: audio.length, sha256: createHash('sha256').update(audio).digest('hex')
        });
        bytes += audio.length;
        const d = seconds == null ? '  reused' : `${seconds.toFixed(2)}s +${gainDb.toFixed(1)}dB`;
        console.log(`   ${key.padEnd(18)} ${d.padStart(16)}  "${text}"`);
      }
    }
  }

  await writeFile(join(OUT, 'manifest.json'), JSON.stringify(manifest, null, 2));
  console.log(`\n${made} generated, ${skipped} reused, ${(bytes / 1024).toFixed(0)} KB total`);
  console.log(`${chars} characters billed to Polly (neural free tier is 1M/month for 12 months)`);
  console.log(`manifest: ${join(OUT, 'manifest.json')}`);
  console.log('Commit these. They are never regenerated at runtime.');
};

main().catch(e => { console.error('FAILED:', e.message); process.exit(1); });
