import { test } from "node:test";
import assert from "node:assert/strict";
import { appendWords, mergePiece, tidyTurn } from "../src/lib/closerTurns";
import { createVoiceActivity, BARGE_IN_GATE } from "../src/lib/voiceActivity";
import { INTENSITIES, pickAttitude, personasMissingDetails, PERSONA_FILE_VERSION } from "../src/data/closerPersonas";
import { buildCustomerSystemPrompt } from "../src/lib/closerPrompts";

test("Speechmatics chunks of one turn become one sentence, words kept as heard", () => {
  // the chunks the before-run showed as separate lines
  const chunks = ["Um .", "My", "name", "is , uh", ".", "And", "I", "w-w-work", "at a .", "Bakery ."];
  const turn = chunks.reduce(appendWords, "");
  assert.equal(tidyTurn(turn), "Um. My name is, uh. And I w-w-work at a bakery.");
  // a block mid-phrase made Speechmatics end a sentence (2026-12-16 call)
  assert.equal(tidyTurn("AM there . Yeah , I wanted to talk about the . New packages you guys launched ."), "AM there. Yeah, I wanted to talk about the new packages you guys launched.");
  assert.equal(tidyTurn("the differences between the . Packages ."), "The differences between the packages.");
  assert.equal(tidyTurn("I want to . I am ready ."), "I want to. I am ready.");
});

test("tidyTurn: capital, closing stop, no punctuation-only turns", () => {
  assert.equal(tidyTurn("so i was going to call you"), "So i was going to call you.");
  assert.equal(tidyTurn(" . "), "");
  assert.equal(tidyTurn(", ."), "");
  assert.equal(tidyTurn("really like it ,"), "Really like it.");
  assert.equal(tidyTurn("is it? yes"), "Is it? Yes.");
});

test("mergePiece: deltas join, cumulative resends replace, duplicates are dropped", () => {
  let t = "";
  for (const p of ["Hello?", " Who", " is", " this?"]) t = mergePiece(t, p);
  assert.equal(t, "Hello? Who is this?");
  assert.equal(mergePiece("Hello? Who", "Hello? Who is this?"), "Hello? Who is this?");
  assert.equal(mergePiece("Send me an email.", "an email."), "Send me an email.");
  assert.equal(mergePiece("Okay", "."), "Okay.");
  assert.equal(mergePiece("Okay.", "And"), "Okay. And");
});

test("every catalog persona has a backstory and a hidden objection", () => {
  assert.deepEqual(personasMissingDetails(), []);
  assert.match(PERSONA_FILE_VERSION, /^\d{4}-\d{2}-\d{2}\.\d+$/);
});

test("intensity picks attitudes from its own mix; only tough/realistic comment on silence", () => {
  for (let i = 0; i < 20; i++) assert.ok(INTENSITIES.tough.attitudes.includes(pickAttitude("tough", () => i / 20)));
  assert.equal(INTENSITIES.patient.silenceNudgeSec, null);
  assert.ok((INTENSITIES.tough.silenceNudgeSec ?? 99) < (INTENSITIES.realistic.silenceNudgeSec ?? 0));
});

test("customer prompt: English only, answers the phone first, backstory, attitude, intensity", () => {
  const p = buildCustomerSystemPrompt({
    product: "Pasta Maker",
    customerName: "Olivia",
    persona: "Skeptical engineer",
    mood: "you're at work",
    attitude: "condescending",
    intensity: "tough",
  });
  assert.match(p, /speak only English/i);
  assert.match(p, /you speak first/i);
  assert.match(p, /water utility/); // backstory
  assert.match(p, /checkable number/); // hidden objection
  assert.match(p, /Let me stop you there/); // condescending attitude
  assert.match(p, /INTENSITY: tough/);
  assert.match(p, /never comment on how they talk/i);
});

test("barge-in gate: faint echo never cuts the customer, real speech does within ~160 ms", () => {
  const frame = (amp: number) => Float32Array.from({ length: 640 }, (_, i) => amp * Math.sin(i / 3));
  const gate = createVoiceActivity(BARGE_IN_GATE);
  let fired = 0;
  // 3 s of quiet room, then echo bursts around 0.005 RMS (what cut the 2026-12-16 call)
  for (let i = 0; i < 75; i++) gate.feed(frame(0.0012));
  for (let i = 0; i < 100; i++) if (gate.feed(frame(i % 10 < 6 ? 0.007 : 0.0012))) fired++;
  assert.equal(fired, 0);
  // the caller talks: fires on the 4th loud frame
  let at = -1;
  for (let i = 0; i < 10; i++) if (gate.feed(frame(0.05)) && at < 0) at = i;
  assert.equal(at, 3);
});
