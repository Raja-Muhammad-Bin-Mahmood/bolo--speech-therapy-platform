import { test } from "node:test";
import assert from "node:assert/strict";
import { energyTrack, passFindings, wavSamples } from "../src/lib/passAcoustics";

const SR = 16000;
/** Audio from [start, end, amplitude] spans over a quiet floor. */
function audio(totalSec: number, spans: [number, number, number][]): Int16Array {
  const x = new Int16Array(Math.round(totalSec * SR));
  for (let i = 0; i < x.length; i++) x[i] = Math.round(Math.sin(i * 1.7) * 8); // floor
  for (const [a, b, amp] of spans) for (let i = Math.round(a * SR); i < Math.round(b * SR); i++) x[i] = Math.round(Math.sin((i * 2 * Math.PI * 180) / SR) * amp);
  return x;
}
const w = (text: string, start: number, end: number) => ({ text, start, end });

test("sound running into a word is a prolongation; a fluent onset isn't", () => {
  const x = audio(12, [[1, 1.4, 4000], [2.2, 3.6, 4000], [5, 5.4, 4000], [5.75, 6.2, 4000], [8, 8.4, 4000]]);
  const words = [w("had", 1, 1.4), w("fish", 3.0, 3.6), w("she", 5.85, 6.2), w("ok", 8, 8.4)];
  const f = passFindings(words, energyTrack(x, SR));
  const pro = f.filter((y) => y.type === "prolongation");
  assert.equal(pro.length, 1);
  assert.equal(pro[0].wordIndex, 1); // 0.8 s of unbroken sound before "fish"; only 0.1 s before "she"
});

test("a silent 3–8 s gap mid-phrase is a block; after punctuation, a filler, or 11 s it is not", () => {
  const x = audio(60, [[1, 1.3, 4000], [5.5, 6, 4000], [7, 7.3, 4000], [11, 11.4, 4000], [12, 12.3, 4000], [16.5, 16.8, 4000], [18.5, 18.8, 4000], [31.5, 32, 4000]]);
  const words = [w("a", 1, 1.3), w("coffee", 5.5, 6), w("please.", 7, 7.3), w("Could", 11, 11.4), w("um", 12, 12.3), w("you", 16.5, 16.8), w("is", 18.5, 18.8), w("probably", 31.5, 32)];
  const blocks = passFindings(words, energyTrack(x, SR)).filter((y) => y.type === "block");
  assert.deepEqual(blocks.map((b) => b.afterIndex), [0]);
});

test("a word spelled as one sound and held (one long unbroken stretch) is a prolongation; a broken one isn't", () => {
  // "Mm-mm,": 2 s held, a 0.6 s break, a short tail (T6)
  const x = audio(12, [[1, 1.3, 4000], [1.5, 3.5, 3000], [4.1, 4.4, 3000], [6, 6.3, 4000], [6.5, 6.8, 3000], [7.2, 7.5, 3000], [7.9, 8.2, 3000]]);
  const f = passFindings([w("cold.", 1, 1.3), w("Mm-mm,", 1.5, 4.4), w("so", 6, 6.3), w("m-m-m", 6.5, 8.2)], energyTrack(x, SR));
  assert.ok(f.some((y) => y.replacesRepetition && y.wordIndex === 1));
  assert.ok(!f.some((y) => y.replacesRepetition && y.wordIndex === 3));
});

test("a recording too quiet to judge gives nothing, and the WAV reader round-trips", () => {
  assert.deepEqual(passFindings([w("a", 1, 2), w("b", 6, 7)], energyTrack(new Int16Array(SR * 8), SR)), []);
  const pcm = audio(1, [[0.2, 0.5, 1000]]);
  const bytes = new Uint8Array(44 + pcm.length * 2);
  const dv = new DataView(bytes.buffer);
  const put = (at: number, s: string) => [...s].forEach((c, i) => (bytes[at + i] = c.charCodeAt(0)));
  put(0, "RIFF"); dv.setUint32(4, 36 + pcm.length * 2, true); put(8, "WAVE"); put(12, "fmt ");
  dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true); dv.setUint32(24, SR, true);
  dv.setUint32(28, SR * 2, true); dv.setUint16(32, 2, true); dv.setUint16(34, 16, true); put(36, "data"); dv.setUint32(40, pcm.length * 2, true);
  pcm.forEach((v, i) => dv.setInt16(44 + i * 2, v, true));
  const back = wavSamples(bytes);
  assert.equal(back?.sampleRate, SR);
  assert.deepEqual(Array.from(back!.samples.slice(0, 50)), Array.from(pcm.slice(0, 50)));
});

/** white-noise hiss ("ssss"): quiet, but crossing zero on most samples */
function withHiss(x: Int16Array, a: number, b: number, amp: number): Int16Array {
  let seed = 7;
  for (let i = Math.round(a * SR); i < Math.round(b * SR); i++) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    x[i] = Math.round(((seed / 0x7fffffff) * 2 - 1) * amp);
  }
  return x;
}

test("a held hiss before an s-word is a prolongation, even too quiet for the loudness rule (T6 'ssss… Sunday')", () => {
  // speech at 4000; the hiss at 120, under the loudness threshold
  const x = withHiss(audio(14, [[1, 1.4, 4000], [5, 5.5, 4000], [9, 9.4, 4000], [12, 12.4, 4000]]), 3.2, 4.8, 120);
  withHiss(x, 7.6, 8.9, 120); // the same hiss before a word that can't start with it
  const f = passFindings([w("cold.", 1, 1.4), w("Sunday", 5, 5.5), w("was", 9, 9.4), w("ok", 12, 12.4)], energyTrack(x, SR));
  const pro = f.filter((y) => y.type === "prolongation");
  assert.equal(pro.length, 1);
  assert.equal(pro[0].wordIndex, 1); // ends 0.2 s before "Sunday" (under the 0.5 s break allowed): on the word
  assert.ok(Math.abs(pro[0].start - 3.2) < 0.05);
});

test("a held 'Mm, m-mm,' leading into 'my' is a prolongation on 'my', taking over the 'Mm' words", () => {
  const x = audio(10, [[1, 1.3, 4000], [2, 3.2, 3000], [3.6, 3.9, 3000], [4.2, 4.5, 4000]]);
  const f = passFindings([w("cold.", 1, 1.3), w("Mm,", 2, 3.2), w("m-mm,", 3.6, 3.9), w("my", 4.2, 4.5)], energyTrack(x, SR));
  const p = f.find((y) => y.type === "prolongation" && y.wordIndex === 3);
  assert.ok(p);
  assert.deepEqual(p.absorbs, [1, 2]);
});

test("a held hiss well before the word sits in the gap (T6b: 'ssss' 2.5 s before 'Sss, Sunday')", () => {
  const x = withHiss(audio(12, [[1, 1.4, 4000], [7, 7.4, 4000]]), 3, 4.4, 120);
  const pro = passFindings([w("cold.", 1, 1.4), w("Sunday", 7, 7.4)], energyTrack(x, SR)).filter((y) => y.type === "prolongation");
  assert.equal(pro.length, 1);
  assert.equal(pro[0].wordIndex, undefined);
  assert.ok(Math.abs(pro[0].end - 4.4) < 0.05);
});

test("a silent 2.5-3 s gap after a word a phrase can't end on ('the') is a block; after 'you' it is not", () => {
  const x = audio(20, [[1, 1.3, 4000], [4, 4.4, 4000], [8, 8.3, 4000], [11, 11.4, 4000]]);
  const words = [w("the", 1, 1.3), w("station.", 4, 4.4), w("you", 8, 8.3), w("tell", 11, 11.4)];
  const blocks = passFindings(words, energyTrack(x, SR)).filter((y) => y.type === "block");
  assert.deepEqual(blocks.map((b) => b.afterIndex), [0]);
});
