#!/usr/bin/env node
// Generates every voice clip once, at build time. Polly is never called on the
// warning path: a round trip there would cost more than the entire latency budget.
//
//   node scripts/generate-voice.mjs --out ../voice
//
// Output: voice/<lang>/<clipKey>.mp3 plus voice/manifest.json

import { PollyClient, SynthesizeSpeechCommand } from '@aws-sdk/client-polly';
import { mkdir, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

const REGION = process.env.AWS_REGION || 'ap-southeast-2';
const OUT = process.argv.includes('--out') ? process.argv[process.argv.indexOf('--out') + 1] : 'voice';
const BUCKETS = [1000, 700, 500, 300, 150];
const FAMILIES = ['brake', 'crash', 'stopped', 'manual'];

// Kajal is bilingual (hi-IN and en-IN) and available on the neural engine.
const VOICES = {
  hi: { VoiceId: 'Kajal', LanguageCode: 'hi-IN', Engine: 'neural' },
  en: { VoiceId: 'Kajal', LanguageCode: 'en-IN', Engine: 'neural' }
};

const DIST = {
  hi: { 1000: 'एक किलोमीटर आगे', 700: 'सात सौ मीटर आगे', 500: 'पाँच सौ मीटर आगे', 300: 'तीन सौ मीटर आगे', 150: 'बहुत पास' },
  en: { 1000: 'one kilometre ahead', 700: 'seven hundred metres ahead', 500: 'five hundred metres ahead', 300: 'three hundred metres ahead', 150: 'very close' }
};

// Wording is deliberately calm and never says "brake" or "stop". A panic stop in
// fog is itself a pile-up risk, so every line asks for gradual slowing.
const LINE = {
  hi: {
    brake:   d => `${d} खतरा, धीरे करें`,
    crash:   d => `${d} दुर्घटना, धीरे करें और लेन न बदलें`,
    stopped: d => `${d} खड़ा वाहन, धीरे करें`,
    manual:  d => `${d} खतरे की सूचना, सावधान रहें`
  },
  en: {
    brake:   d => `Hazard ${d}, slow down`,
    crash:   d => `Accident ${d}, slow down and stay in lane`,
    stopped: d => `Stopped vehicle ${d}, slow down`,
    manual:  d => `Hazard reported ${d}, stay alert`
  }
};

// The closest bucket is the only one that gets urgency in the wording.
const URGENT = {
  hi: { brake: 'खतरा बहुत पास, अभी धीमी करें', crash: 'दुर्घटना बहुत पास, अभी धीमी करें', stopped: 'खड़ा वाहन बहुत पास, अभी धीमी करें', manual: 'खतरा बहुत पास, सावधान' },
  en: { brake: 'Hazard very close, slow down now', crash: 'Accident very close, slow down now', stopped: 'Stopped vehicle very close, slow down now', manual: 'Hazard very close, stay alert' }
};

const polly = new PollyClient({ region: REGION });

async function synth(text, voice) {
  const r = await polly.send(new SynthesizeSpeechCommand({
    Text: text, OutputFormat: 'mp3', SampleRate: '24000', TextType: 'text', ...voice
  }));
  return Buffer.from(await r.AudioStream.transformToByteArray());
}

const main = async () => {
  const manifest = { generatedAt: new Date().toISOString(), region: REGION, clips: [] };
  let n = 0, bytes = 0;

  for (const lang of Object.keys(VOICES)) {
    await mkdir(join(OUT, lang), { recursive: true });
    for (const family of FAMILIES) {
      for (const bucket of BUCKETS) {
        const text = bucket === 150
          ? URGENT[lang][family]
          : LINE[lang][family](DIST[lang][bucket]);
        const key = `hz_${family}_${bucket}`;
        const audio = await synth(text, VOICES[lang]);
        const path = join(OUT, lang, `${key}.mp3`);
        await writeFile(path, audio);
        manifest.clips.push({
          key, lang, text,
          path: `/voice/${lang}/${key}.mp3`,
          bytes: audio.length,
          sha256: createHash('sha256').update(audio).digest('hex')
        });
        n++; bytes += audio.length;
        process.stdout.write(`  ${lang}/${key}  ${String(audio.length).padStart(6)} B  "${text}"\n`);
      }
    }
  }

  await writeFile(join(OUT, 'manifest.json'), JSON.stringify(manifest, null, 2));
  console.log(`\n${n} clips, ${(bytes / 1024).toFixed(0)} KB total, manifest written to ${OUT}/manifest.json`);
  console.log('Commit these to the repo. They are never regenerated at runtime.');
};

main().catch(e => { console.error('FAILED:', e.message); process.exit(1); });
