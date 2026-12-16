/**
 * Turning streamed call transcription into one readable line per turn.
 *
 * The services send text in pieces. Gemini Live's input/output transcription
 * pieces are deltas ("Hello", " who", " is this?"), but a resend of the whole
 * text so far is handled too; Speechmatics finals arrive a few words at a
 * time with punctuation as separate tokens ("is , uh", "."). One turn is
 * built from all its pieces and tidied once for display.
 */

/** Add one streamed piece to the text so far (delta or cumulative). */
export function mergePiece(sofar: string, piece: string): string {
  if (!piece) return sofar;
  if (!sofar) return piece;
  const a = sofar.trim();
  const b = piece.trim();
  if (!b) return sofar;
  // cumulative resend: the new piece already contains what we have
  if (b.length >= a.length && b.toLowerCase().startsWith(a.toLowerCase())) return piece;
  // a repeated piece (sent by two channels)
  if (a.toLowerCase().endsWith(b.toLowerCase()) && b.length > 3) return sofar;
  // delta: keep its own leading space if it has one
  if (/^\s/.test(piece) || /\s$/.test(sofar)) return sofar + piece;
  // punctuation or a word-continuation glued to the previous piece
  if (/^[.,!?;:…'’)\]]/.test(b)) return sofar + piece;
  return `${sofar} ${piece}`;
}

/** Add a Speechmatics-style chunk (words joined by spaces, punctuation as
 *  its own token) to a turn. */
export function appendWords(sofar: string, chunk: string): string {
  const c = chunk.trim();
  if (!c) return sofar;
  return sofar ? `${sofar} ${c}` : c;
}

const NO_END_STOP = /\b(the|a|an|to|of|my|your|our|their|his|her|its|and|but|or|for|with|from|at|in|on|about|between|into|than)\.\s+(\S+)/gi;

/**
 * One turn as a proper sentence (or sentences): single spaces, no space
 * before punctuation, no stray punctuation-only pieces, a capital first
 * letter and closing punctuation. The words themselves (fillers, repeats,
 * "w-w-work") are kept exactly as heard.
 */
export function tidyTurn(text: string): string {
  let t = text.replace(/\s+/g, " ").trim();
  if (!t) return "";
  t = t.replace(/\s+([.,!?;:…])/g, "$1"); // "is , uh ." -> "is, uh."
  t = t.replace(/([.,!?;:])(?:\s*[.,;:])+/g, "$1"); // ". ." / ", ." -> "."
  t = t.replace(/^[.,!?;:…\s]+/, ""); // leading stray punctuation
  if (!/[\p{L}\p{N}]/u.test(t)) return "";
  // A pause mid-phrase (a block on the next word) makes the transcriber end
  // a sentence after a word no sentence ends on: "about the. New packages".
  // Drop that stop when the turn goes on.
  // A new "I …" after it is more likely a fresh start ("I want to. I am ready."): kept.
  t = t.replace(NO_END_STOP, (m, w: string, next: string) => (/^I(['’]|$)/.test(next) ? m : `${w} ${next.charAt(0).toLowerCase()}${next.slice(1)}`));
  // capital after a sentence end
  t = t.replace(/([.!?]\s+)(\p{Ll})/gu, (_m, p: string, c: string) => p + c.toUpperCase());
  t = t.replace(/^(\p{Ll})/u, (c) => c.toUpperCase());
  t = t.replace(/,$/, "");
  if (!/[.!?…]["')\]]*$/.test(t)) t += ".";
  return t;
}
