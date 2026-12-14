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
