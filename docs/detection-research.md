# Bolo — stammer detection research (Phase 3, step 2)

Written 2026-12-13. Purpose: choose how Bolo should detect stammers (sound/syllable repetition, whole-word repetition, prolongation, block, plus the non-stutter categories filler, revision/restart and ordinary pause), **on the right word or gap, with few false alarms**. Nothing here is built yet. Options that cost money or send audio to a new place need the user's "yes".

Status of the evidence: the user's natural stammers are being labelled now (`npm run -s find:candidates`, then `/debug/label?debug=1&rec=<id>`). The candidate scanner is **measured against those labels with `npm run -s measure:candidates`** before any detector is chosen; the table in §6 is filled in from that output.

## 1. What the user's own recordings already show

Provider output on the same stammers (saved provider messages, no new calls):

| Recording | What was said | Speechmatics (final words) | Deepgram nova-2 (final words) |
|---|---|---|---|
| T5 `15-33-30` (deliberate) | p-p-p-Paris, m-m-m-mat | "per per per Paris", "Mar May May May" | lost: 3 words for the whole passage |
| T5 `15-33-30` (deliberate) | b-b-brother, c-c-cat | "But", "The" (target word lost) | lost |
| T1 `15-14-12` (natural) | struggle on "passengers" | "P P … p P … p passengers" | "Most of the Most of the most of the pub passengers" |
| `11-12-10` (natural) | "carriage" | "Ka ka car car Car" | "car car car car. Car. Car. Car." |
| `11-10-41` (natural) | "passengers" | "Per Per" | "puh" |
| (a) `17-50-16` (natural) | "quickly" | "quick quick quickly" | "quickly" |
| T4 `15-28-29` (deliberate) | whole-word repetitions | all 3 kept | all 3 kept |

Findings:
- **Speechmatics keeps part-words and sound repetitions most of the time** (5 of 6 observed sound-repetition episodes), but sometimes replaces the target word ("b-b-brother" → "But"). It is the strongest free signal we have, and Bolo ignores it today.
- **Deepgram nova-2 normalises them away or mangles them** ("pub", "puh", nothing at all on T5). Whole-word repetitions survive in both.
- Both return **per-word confidence** (Speechmatics "But" 0.61 where "brother" was stuttered, Deepgram "sat" 0.63 after the stuttered "cat"). Unused today.
- Speechmatics' `disfluency` tag covers **fillers only** ("um", "uh", "hmm"; seen in T3 and (a)). Deepgram `filler_words=true` likewise only covers fillers. Neither provider tags stutters.
- Blocks and prolongations are **not represented in any transcript**: they show up only as voice energy with no word, a word far longer than expected, or a voiced onset before the word (the candidate scanner's acoustic signals).

## 2. Options compared

Licence notes are what the sources say today; verify again before any commercial release. **Open question for the user: is Bolo meant to be commercial?** Several datasets and models below are non-commercial only.

| Option | Output | Granularity | Code / checkpoint | Licence | Hardware | Post-session latency (est.) | Cost | Where audio goes |
|---|---|---|---|---|---|---|---|---|
| **A. Provider signals** (Speechmatics verbatim part-words and repetition runs, word confidence, Deepgram fillers) | words, part-words, confidence | word | already in Bolo | our provider contracts | none | 0 (live) | $0 extra (already paid) | Speechmatics/Deepgram (as today) |
| **B. Acoustic rules** (voice with no word, held sound, long word, long voiced onset, repeated bursts — the candidate scanner) | regions | ~10 ms | written (`src/lib/debug/stammerCandidates.ts`) | ours | browser | < 1 s for 60 s | $0 | stays on device |
| **C. Phoneme recognition**: `facebook/wav2vec2-lv-60-espeak-cv-ft` (CTC, IPA phones), aligned against the words (or the passage in Script Mode); rules or Dysfluent-WFST decoding on top | phone sequence with times; repeated/inserted/stretched phones | ~20 ms frames | checkpoint public; ONNX conversions exist (`onnx-community/wav2vec2-lv-60-espeak-cv-ft-ONNX`, community, unverified in the browser) | Apache-2.0 (model card) | browser (WebGPU/WASM, ~300–600 MB one-time download, 1–2 GB RAM) **or** a small GPU/CPU backend | browser WebGPU: a few s per minute; WASM: ~0.5–1.5× real time; GPU backend: 1–3 s warm, 10–40 s cold start | browser $0; Modal T4 ~$0.59/h billed per second → ~$3–15/month at low volume (scale to zero); always-on T4 ~$430/month | browser: stays on device; backend: our own function (Modal or similar) |
| **D. Dysfluent WFST** (Interspeech 2025): zero-shot decoder over C's phone emissions; detects repetitions, insertions, deletions, prolongations by FST topology | phones + dysfluency spans | phone | paper; official repo not found in this search (community Rust port exists, unverified); uses the k2 toolkit | unknown until code is found | same as C (decoder is cheap) | adds < 1 s | as C | as C |
| **E. Word-level SSL classifier** (Shih et al. 2024, WavLM-Large, pretrained on LibriSpeech with synthetic stutters, fine-tuned on SEP-28k; code `atosystem/SpeechSSLStutterDetect`) | per-word stutter / type | word | code yes; trained weights not confirmed | code licence to check; **SEP-28k licence unclear** (CC BY-SA 4.0 per one 2026 paper; the SEP-28k-E extension is CC BY-NC 4.0) | GPU backend (WavLM-Large ~316 M params) | 2–5 s warm, cold start 20–60 s | ~$5–20/month at low volume; plus our own training/fine-tune time | backend |
| **F. Clip-level SEP-28k classifiers** (e.g. WavLM+LoRA on Hugging Face) | label per 3 s clip | 3 s clip | community checkpoints | mixed; dataset terms as above | backend or heavy browser | as E | as E | backend |
| **G. YOLO-Stutter** (Interspeech 2024): region-wise detection from soft speech–text alignment; fits Script Mode | type + time region | region | code + checkpoints released; needs a VITS model; a 2025 comparison reports missing details and inconsistencies in the released code | check repo | GPU backend | seconds | as E | backend |
| **H. SSDM / SSDM 2.0** (NeurIPS 2024): articulatory gestures + LLM | type + region + text | region | dataset (Libri-Dys) released; full model code not confirmed | — | large GPU | slow | high | backend |
| **I. Verbatim ASR, open**: CrisperWhisper (keeps stutters, fillers, false starts, word timestamps) | verbatim words with times | word | weights public | **non-commercial only** (CC BY-NC 4.0 / Nyra licence) | GPU backend | seconds | as E | backend |
| **J. Verbatim ASR, hosted**: AssemblyAI STT-3.7 with `disfluencies: true` (docs: keeps repetitions, stutters, false starts) | verbatim words with times | word | API | commercial API | none | async: tens of seconds | $0.21/h of audio async (~$0.0035/min); streaming $0.30/h | **a new vendor** (AssemblyAI) |
| Datasets: FluencyBank / UCLASS | — | — | FluencyBank research data needs faculty-sponsored TalkBank membership; UCLASS free for research/teaching with attribution | FluencyBank CC BY-NC-SA (no commercial products); UCLASS research/teaching | — | — | — | — |

Not pursued: training our own model from scratch (no licensed data at scale, and the user's own labelled minutes are the test set, not training data).

## 3. What each option can and can't catch (for Bolo's categories)

| Category | A provider | B acoustic | C/D phonemes | E word-level SSL | J verbatim ASR |
|---|---|---|---|---|---|
| Sound/syllable repetition | good with Speechmatics (5/6 seen), target word sometimes lost | bursts before a word: some | **best fit**: "p p p" survives as repeated phones | trained for it | claims to keep stutters |
| Whole-word repetition | good (both) | — | good | good | good |
| Prolongation | — | held sound, long word: yes (to be measured) | stretched phone: yes | trained for it | partly (word timing) |
| Block | — | voice/no-word and tense onset only; silence alone is never a block | partial (missing/inserted phones before a word) | trained for it, weakest class in SEP-28k papers | — |
| Filler | good (tagged) | — | — | yes | yes |
| Restart/revision | phrase repeated: yes | — | — | weak | yes |
| Right word/gap | word times from the provider | gap vs word from times | **aligned phones → exact word** | word level by design | word times |

## 4. Recommended architecture

Two tiers, one event model (Phase 2's `sessionMoments`), precision first:

1. **Live (browser, during the session):** only high-confidence events. Speechmatics part-word/repetition runs and whole-word repetitions from either provider, fillers from the providers' tags, and "possible" prolongations from a held sound of at least ~0.5 s. No live blocks unless there is struggle evidence (voice with no word followed by the word, or a fragment). Ordinary pauses stay pauses.
2. **After Stop (post-session analysis):** a phoneme pass over the session audio (option C), aligned to the final transcript, and in Script Mode to the passage. Phone-level rules (repeated initial phones, a phone held far beyond its normal length, phones with no word) plus the acoustic signals (B) produce the reviewed events, each on a word or gap, each with a confidence and a plain reason. Uncertain ones show as "possible" and don't count in scores.
3. **The user confirms or dismisses** in the review, as today. Only confirmed stutter-like events feed scores and recommendations.

Where the phoneme pass runs is the main decision (options below).

## 5. The choice (2–3 concrete options)

**Option 1 — "Free signals only" (no new cost, nothing new leaves the device).** Promote the candidate scanner's signals into the detector: Speechmatics verbatim part-words and repetition runs, word confidence, voice with no word, held sounds, long words and long onsets. Tune them on half of the user's labels and report on the other half. Cost $0. Limit: it depends on Speechmatics keeping the fragment, and blocks/prolongations rest on acoustic rules alone.

**Option 2 — Option 1 + phoneme pass in the browser (recommended).** Add `wav2vec2-lv-60-espeak-cv-ft` (Apache-2.0) as an ONNX model run in the browser after Stop (WebGPU where available, WASM otherwise), aligned to the transcript/passage. Audio never leaves the device; cost $0. First step is a free feasibility test on the labelling page with the user's recordings: does it load on this laptop (2 GB RAM free at the time of writing), how long it takes per minute, and how many confirmed stammers its phones show. Risks: a 300–600 MB one-time download, memory on low-end phones (fallback: skip the pass and keep Option 1's events), and the community ONNX conversion is unverified.

**Option 3 — Option 1 + phoneme pass (and later a word-level classifier) on a small backend.** The same model on a serverless GPU (e.g. Modal T4, ~$0.59/h billed per second, scale to zero): about $3–15/month at low volume, 1–3 s per session warm, 10–40 s on a cold start. Audio goes to our own function after Stop, not to a new third party. Needs a deploy and a new paid account: the user's "yes" first. It also opens the door to option E (WavLM word-level) if the SEP-28k licence fits Bolo's plans.

Small add-on for any option, needs a "yes" (new vendor, costs money): **a one-off AssemblyAI STT-3.7 verbatim pass over the existing recordings** (about 13 minutes of audio ≈ $0.05) to see whether a verbatim ASR keeps the user's stammers better than Speechmatics. That's a measurement only, not a product decision.

**Recommendation: Option 2**, with Option 3 as the fallback if the browser test fails on speed or memory. Reasons: phoneme recognition is the only approach that keeps "p-p-p" and stretched sounds and lands them on the exact word; the model is Apache-2.0 (no dataset licence problem); and in the browser it costs nothing and keeps the user's voice on the device. The trained stutter classifiers (E–H) depend on SEP-28k/FluencyBank terms, need a GPU backend, and are judged on podcast clips, not on this user's speech.

## 6. Measurements

Filled in from `npm run -s measure:candidates` once the labelling is done. Real speech only; the scripted (deliberate) events are reported separately, and synthetic fixtures (`npm run harness:dsp`, 7 of 15 failing) are a separate table in step 3.

| Signal | Answered | Yes | No | Precision |
|---|---|---|---|---|
| (pending the user's labels) | | | | |

Scanner recall on natural stammers: pending (stammers the user adds by hand count as misses).

Per type, after building (Phase 3 step 3), on recordings it was **not** tuned on: precision, recall, right-word/gap rate, false alarms per minute on the fluent controls (T1, T2, T10), boundary error (ms) and live latency, with sample sizes. No single overall accuracy number.

## 7. Verbatim bake-off results (2026-12-14)

All 17 recordings (11.97 min) through AssemblyAI STT-3.7 (`disfluencies: true`, `language_code: en`) and ElevenLabs Scribe v2 (verbatim, word timestamps). Cost $0, covered by the free credit and the free plan. Gemini was skipped. Scored by `npm run -s score:verbatim`, offline.

**Answer key, built automatically (no hand labelling):**
- **Script events:** each recording is aligned to every test script, and the best match (at least 60 % of the script's words) decides which script was read. test.json was wrong for 5 of the 14 script recordings. The four "11:xx" takes tagged T2–T5 are all the T1 passage, and `15-36-59` (tagged T7) is T8. Event times come from the AssemblyAI and ElevenLabs words. Result: 18 stammer and filler events plus 3 blocks.
- **Natural stammers:** confirmed when 2 or more of AssemblyAI, ElevenLabs and Speechmatics agree (same type, overlapping time). Confirmed: 26 (10 fillers, 7 sound repetitions, 4 word repetitions, 4 revisions, 1 prolongation). Another 24 come from one source only; they are marked unsure and left out of the scores.
- The user's own answers win over the automatic key: decisions on the labelling page, and the review screen's That happened / Not right, now mirrored to `recordings/<id>/review-answers.json`.

**Results.** Natural stammers are scored leave-one-out for the three voters: a voter is scored only on events the other two agree on. Blocks are excluded.

| Source | Natural caught | Natural type right | Script caught | Script type right | Script right word | Found by this source alone |
|---|---|---|---|---|---|---|
| Speechmatics (live) | 13/18 (72 %) | 72 % | 7/16 (44 %) | 38 % | 38 % | 0 |
| Deepgram (live) | 13/22 (59 %) | 50 % | 5/10 (50 %) | 50 % | 40 % | 1 |
| AssemblyAI STT-3.7 | 15/17 (88 %) | 82 % | 14/18 (78 %) | 67 % | 72 % | 5 |
| ElevenLabs Scribe v2 | 14/14 (100 %) | 93 % | 15/18 (83 %) | 72 % | 67 % | 17 |

- **Sound repetitions:** AssemblyAI and ElevenLabs both catch all 4 scripted ones on the right word ("P-P-P-P-Paris", "c- c- c- cat"). Speechmatics catches 2 of 4; Deepgram catches none of the right type.
- **Single-source events are mostly real stammers missed by the others, not noise.** Examples: ElevenLabs' "t-t-t-t-t-t-t-t-train" (AssemblyAI just wrote "train"), and "M-m-m-m-mo-mo-most-mostly" on T2 (AssemblyAI wrote it in Devanagari). Of the 23 non-filler single-source events, 11 also have an acoustic candidate. So the 2-of-3 rule undercounts, and ElevenLabs' recall is, if anything, understated.
- **AssemblyAI language drift:** even with `language_code: en`, it switched to Devanagari in 2 of 17 recordings (20 words). It turned English stammered speech into "म म म म", which lost a real stammer. ElevenLabs transcribed real Hindi words as Hindi, which is correct.
- **Prolongations (6 scripted):** text catches only extreme ones. AssemblyAI wrote "Sssssssunday" and ElevenLabs "Sss, Sss," / "fff-fish". Each caught 3 of 6, but only 1 of 6 with the right type. The acoustic scanner flagged 3 of 6.
- **Blocks (3 scripted):** the verbatim word times show a gap of at least 0.5 s at 3 of 3. But relaxed pauses on T2 show the same gap (1–2 of 3), so text can't tell a block from a pause. The acoustic scanner flagged 1 of 3.
- **Word timing:** there are no hand-timed words, so this measures agreement only. Each source's word start against the median of the others: Speechmatics 60 ms, AssemblyAI 67 ms, ElevenLabs 69 ms, Deepgram 106 ms. Within 100 ms: 46–75 %.
- **Speed:** ElevenLabs takes 1–2 s per recording, AssemblyAI about 5.5 s (upload, then polling).
- **Limits:** small samples (26 natural, 18 scripted, 3 blocks, 6 prolongations). The voters are also being scored, which is why leave-one-out is used.

### Recommended architecture (after the bake-off)

1. **Live (during the session):** current providers, conservative. Speechmatics part-words (the verbatim lane), whole-word repetitions from either provider, and fillers. No live blocks. Pauses stay pauses.
2. **After Stop:** ElevenLabs Scribe v2 on the session audio, called from an edge function (key server-side). Then the same rules (`verbatimEvents`) and the same vote with Speechmatics' live words:
   - 2 sources agree: shown as a suggestion;
   - ElevenLabs alone: shown as "possible".
   
   AssemblyAI is the fallback (similar recall, better per-attempt timing, deletion on request), but its language drift is a real risk for this user.
3. **Blocks and prolongations:** acoustic analysis placed by the verbatim word times:
   - a word gap becomes a block only with struggle evidence (voicing or tension in the gap, a fragment next to it, an abrupt onset);
   - a word is a prolongation when it is far longer than expected and holds one steady sound.
   
   No ML model yet.
4. The review screen's That happened / Not right are the labels from now on. They also become the training and test data if a model is ever needed.

**GPU model: not needed yet.** Repetitions, revisions and fillers are covered by verbatim text. Blocks and prolongations have too few examples (3 + 6, all deliberate) to justify a model or to measure one. Build the acoustic rules first; only reconsider a GPU model if they fail on the user's confirmed review answers.

## Sources

- SEP-28k: [arXiv 2102.12394](https://arxiv.org/abs/2102.12394), [Apple ML research](https://machinelearning.apple.com/research/stuttering-event-detection), [SEP-28k-E (CC BY-NC 4.0)](https://github.com/th-nuernberg/ml-stuttering-events-dataset-extended), [2026 paper stating CC BY-SA 4.0](https://arxiv.org/html/2604.27279)
- FluencyBank access: [talkbank.org/fluency/access](https://talkbank.org/fluency/access.html), [TalkBank ground rules](https://talkbank.org/share/rules.html); UCLASS: [UCL](https://www.uclass.psychol.ucl.ac.uk/)
- Word-level SSL detection: [Shih et al., arXiv 2409.10704](https://arxiv.org/abs/2409.10704v1); clip-level example: [WavLM LoRA on HF](https://huggingface.co/pmootr/stuttering-detection-wavlm-lora); [wav2vec 2.0 in stuttering therapy, arXiv 2204.03417](https://arxiv.org/abs/2204.03417v2)
- YOLO-Stutter: [arXiv 2408.15297](https://arxiv.org/abs/2408.15297v3), [comparative study 2509.00058](https://arxiv.org/html/2509.00058v1), [Time and Tokens benchmark](https://arxiv.org/html/2409.13582v1)
- Dysfluent WFST: [arXiv 2505.16351](https://arxiv.org/abs/2505.16351), [Interspeech 2025](https://www.isca-archive.org/interspeech_2025/guo25d_interspeech.html); earlier aligner [arXiv 2312.12810](https://arxiv.org/pdf/2312.12810)
- SSDM: [arXiv 2408.16221](https://arxiv.org/abs/2408.16221v3), SSDM 2.0 [arXiv 2412.00265](https://export.arxiv.org/pdf/2412.00265)
- Phoneme model: [facebook/wav2vec2-lv-60-espeak-cv-ft](https://huggingface.co/facebook/wav2vec2-lv-60-espeak-cv-ft), [ONNX conversion](https://hf-cn0.pages.dev/onnx-community/wav2vec2-lv-60-espeak-cv-ft-ONNX), [fp16 ONNX export](https://huggingface.co/sadda-speech/wav2vec2-espeak-ctc)
- Verbatim ASR: [CrisperWhisper](https://github.com/nyrahealth/CrisperWhisper), [CrisperWhisper on HF](https://huggingface.co/nyrahealth/CrisperWhisper); [AssemblyAI verbatim](https://www.assemblyai.com/blog/verbatim-transcription-api), [AssemblyAI pricing](https://www.assemblyai.com/docs/pricing)
- Provider features: [Speechmatics word tagging](https://docs.speechmatics.com/features/word-tagging), [Deepgram filler words](https://developers.deepgram.com/docs/filler-words)
- Backend cost: [Modal pricing](https://modal.com/pricing), [Modal T4](https://modal.com/blog/nvidia-t4-price-article)
