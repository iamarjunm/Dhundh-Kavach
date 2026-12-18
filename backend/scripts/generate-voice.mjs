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
import { LANGUAGES, DISTANCE_BUCKETS, FAMILIES, GENERIC, phraseFor, clipKey, clipPath }
  from '../src/i18n.mjs';

const arg = (flag, fallback) => {
  const i = process.argv.indexOf(flag);
  return i === -1 ? fallback : process.argv[i + 1];
};
const OUT    = arg('--out', 'voice');
const FORCE  = process.argv.includes('--force');
const REGION = process.env.AWS_REGION || 'ap-southeast-2';
const LANGS  = arg('--lang', Object.keys(LANGUAGES).join(',')).split(',');

const polly = new PollyClient({ region: REGION });

async function synth(text, voice) {
  const r = await polly.send(new SynthesizeSpeechCommand({
    Text: text, OutputFormat: 'mp3', SampleRate: '24000', TextType: 'text', ...voice
  }));
  return Buffer.from(await r.AudioStream.transformToByteArray());
}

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
        text: g === 'generic' ? L.generic : L.genericClose
      })),
      ...FAMILIES.flatMap(family => DISTANCE_BUCKETS.map(bucket => ({
        key: clipKey(family, bucket),
        text: phraseFor(lang, family, bucket)
      })))
    ];

    {
      for (const { key, text } of jobs) {
        const path = join(OUT, lang, `${key}.mp3`);

        // Regenerating identical audio costs Polly characters for nothing.
        let audio = FORCE ? null : await existing(path);
        if (audio) { skipped++; }
        else { audio = await synth(text, L.voice); made++; chars += text.length; }

        await writeFile(path, audio);
        manifest.clips.push({
          key, lang, text, path: clipPath(lang, key),
          bytes: audio.length, sha256: createHash('sha256').update(audio).digest('hex')
        });
        bytes += audio.length;
        console.log(`   ${key.padEnd(18)} ${String(audio.length).padStart(6)} B  "${text}"`);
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
