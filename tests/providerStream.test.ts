/**
 * Phase 2 transport: audio is kept from the first sample, flushed when the
 * socket is ready, resent from the last final word after a reconnect, and
 * every stream knows the sample its t=0 sits on.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { AudioBacklog, combineHealth, reconnectDelayMs, resumeSample, streamingState, toPcm16 } from "../src/lib/providerStream";

const chunk = (n: number, v = 0.1) => new Float32Array(n).fill(v);

test("audio captured before the socket is ready is sent first, from sample 0", () => {
  const b = new AudioBacklog();
  b.push(chunk(4096), 0);
  b.push(chunk(4096), 4096);
  b.push(chunk(4096), 8192); // 0.77 s captured, nothing sent yet
  assert.equal(b.unsentSec, 12288 / 16000);
  b.beginStream();
  const sent: number[] = [];
  b.drain((_d, start) => sent.push(start));
  assert.deepEqual(sent, [0, 4096, 8192]);
  assert.equal(b.streamStart, 0);
  assert.equal(b.unsentSec, 0);
  // Live audio afterwards goes straight through.
  b.push(chunk(4096), 12288);
  b.drain((_d, start) => sent.push(start));
  assert.deepEqual(sent, [0, 4096, 8192, 12288]);
  assert.equal(b.messagesOnStream, 4);
});

test("chunks without an index continue the running count", () => {
  const b = new AudioBacklog();
  b.push(chunk(100));
  b.push(chunk(100));
  b.beginStream();
  const starts: number[] = [];
  b.drain((_d, s) => starts.push(s));
  assert.deepEqual(starts, [0, 100]);
});

test("a reconnected stream resumes mid-chunk at the end of the last final word", () => {
  const b = new AudioBacklog();
  for (let i = 0; i < 10; i++) b.push(chunk(1600, i / 10), i * 1600); // 1 s
  b.beginStream();
  b.drain(() => {});
  // Provider dropped; last final word ended at 0.55 s = sample 8800.
  b.beginStream(resumeSample(0.55, 0, 16000));
  const pieces: { start: number; len: number; first: number }[] = [];
  b.drain((d, start) => pieces.push({ start, len: d.length, first: d[0] }));
  assert.equal(b.streamStart, 8800);
  assert.equal(pieces[0].start, 8800);
  assert.equal(pieces[0].len, 1600 - (8800 - 8000)); // sliced inside chunk 5
  assert.ok(Math.abs(pieces[0].first - 0.5) < 1e-6);
  assert.equal(pieces.length, 5);
});

test("sent audio older than the retain window is released; resume clamps to what is held", () => {
  const b = new AudioBacklog({ retainSec: 1 });
  for (let i = 0; i < 50; i++) b.push(chunk(1600), i * 1600); // 5 s
  b.beginStream();
  b.drain(() => {});
  assert.ok(b.oldest >= 4 * 16000 - 1600, `oldest ${b.oldest}`);
  b.beginStream(0); // asks for audio that is gone
  b.drain(() => {});
  assert.equal(b.streamStart, b.oldest);
});

test("unsent audio is capped when no socket ever comes up", () => {
  const b = new AudioBacklog({ maxUnsentSec: 2, retainSec: 0 });
  for (let i = 0; i < 40; i++) b.push(chunk(1600), i * 1600); // 4 s, never sent
  assert.ok(b.unsentSec <= 2.0001);
  assert.equal(b.droppedSamples, 2 * 16000);
});

test("PCM16 is half the bytes of float32 and clips", () => {
  const out = new Int16Array(toPcm16(new Float32Array([0, 1, -1, 2])));
  assert.equal(out.byteLength, 8);
  assert.deepEqual(Array.from(out), [0, 32767, -32768, 32767]);
});

test("health: slow above 2 s of lag; the worst working lane wins; backoff grows", () => {
  assert.equal(streamingState(0.4), "live");
  assert.equal(streamingState(2.5), "slow");
  const h = combineHealth({ state: "live", lagSec: 0.1, reconnects: 0 }, { state: "reconnecting", lagSec: 3, reconnects: 1 });
  assert.equal(h.state, "reconnecting");
  assert.equal(h.reconnects, 1);
  // One lane lost but the other still live → not "lost".
  assert.equal(combineHealth({ state: "live", lagSec: 0, reconnects: 0 }, { state: "lost", lagSec: 0, reconnects: 4 }).state, "live");
  assert.deepEqual([1, 2, 3, 4, 5].map(reconnectDelayMs), [500, 1000, 2000, 4000, 4000]);
});
