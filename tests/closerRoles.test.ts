/**
 * Closer role cards and the role lock (2026-12-16: the customer turned into
 * a salesperson when the caller asked about "your packages").
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { PERSONAS } from "../supabase/functions/_shared/closerCatalog.ts";
import { SERVICE_SCENARIOS, roleCard, toThirdPerson } from "../src/data/closerPersonas";
import { buildCallPrompt } from "../src/lib/closerPrompts";
import type { CallContext } from "../src/lib/closerTypes";

const sell = (persona: string): CallContext => ({ callType: "sell", product: "Jigsaw", customerName: "Michael", persona, mood: "you're watching TV", attitude: "confident", intensity: "realistic" });
const service = (id: string): CallContext => {
  const s = SERVICE_SCENARIOS.find((x) => x.id === id)!;
  return { callType: "customer", scenarioId: id, product: s.business.split(",")[0], customerName: s.staff.name, persona: s.staff.who, mood: s.staff.mood, attitude: "neutral", intensity: "realistic" };
};

test("every call has a full role card, written about them (no 'you' in their part)", () => {
  const ctxs = [...PERSONAS.map(sell), ...SERVICE_SCENARIOS.map((s) => service(s.id))];
  for (const c of ctxs) {
    const card = roleCard(c);
    assert.ok(card, `${c.persona}: no card`);
    for (const v of [card.them.name, card.them.who, card.them.backstory, card.them.mood, card.them.wants, card.you, card.about, card.goodOutcome]) assert.ok(v && v.trim().length > 1, `${c.persona}: empty field`);
    for (const f of [card.them.backstory, card.them.mood]) assert.doesNotMatch(f, /\byou(r|'re|'ve)?\b/i, `${c.persona}: "${f}"`);
  }
  assert.equal(toThirdPerson("You're 16 and answered your mum's phone. You find it funny."), "They're 16 and answered their mum's phone. They find it funny.");
});

test("the hidden objection never reaches the card", () => {
  const card = roleCard(sell("Teenager borrowing the phone"))!;
  assert.doesNotMatch(JSON.stringify(card), /ask for a better time/);
});

test("both call types lock the role at the top of the prompt", () => {
  const p = buildCallPrompt(sell("New parent with a crying baby"));
  const lock = p.indexOf("# YOUR ROLE NEVER CHANGES");
  assert.ok(lock > 0 && lock < p.indexOf("# OPENING"), "role lock comes before the opening");
  assert.match(p, /Packages\? What packages\? You called me\./);
  assert.match(p, /You are Michael/);
  assert.match(p, /never describe "our" products or packages/);

  const b = buildCallPrompt(service("bank-packages"));
  assert.ok(b.indexOf("# YOUR ROLE NEVER CHANGES") < b.indexOf("# OPENING"));
  assert.match(b, /Good afternoon, Northfield Bank, this is Priya/);
  assert.match(b, /Plus: £6 a month/);
  assert.match(b, /Never become the customer/);
  assert.match(b, /The caller: They're thinking of opening a current account/);
  assert.match(b, /Speak only English/);
  assert.doesNotMatch(b, /salesperson/i);
});

test("every service scenario builds a prompt with its own greeting and facts", () => {
  for (const s of SERVICE_SCENARIOS) {
    const p = buildCallPrompt(service(s.id));
    assert.ok(p.includes(`with your usual greeting: "${s.greeting}"`), s.id);
    for (const f of s.facts) assert.ok(p.includes(f), `${s.id}: fact missing`);
    assert.ok(p.includes(s.snag), `${s.id}: snag missing`);
    assert.ok(!JSON.stringify(roleCard(service(s.id))).includes(s.snag), `${s.id}: snag shown on the card`);
  }
});
