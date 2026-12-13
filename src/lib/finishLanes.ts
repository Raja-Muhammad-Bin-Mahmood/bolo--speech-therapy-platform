/**
 * BOLO — ending a live session without losing the last words (Phase 2).
 *
 * Before Phase 2, Stop closed both provider sockets at once, so the words
 * still being processed never became final (3 of 6 valid recordings lost
 * their last words: "I said three times right now, and it didn't", "the",
 * "mat"). Now Stop stops the mic, each lane sends its end-of-stream message
 * (Speechmatics EndOfStream, Deepgram CloseStream) and the review is built
 * once both lanes have delivered their last finals, or after a timeout.
 */
import { combineHealth, type LinkHealth } from "./providerStream";

/** Base wait for the last finals after Stop (each lane adds up to 8 s while its upload is behind). */
export const FINALS_TIMEOUT_MS = 4000;

export interface FinishableLane {
  finish: (timeoutMs?: number) => Promise<void>;
}

/**
 * Ask every lane to finish and wait for all of them, then give React one
 * beat to commit the state the last finals produced (the caller reads it
 * through a ref to its newest finish callback).
 */
export async function waitForFinals(lanes: FinishableLane[], timeoutMs = FINALS_TIMEOUT_MS): Promise<void> {
  await Promise.all(lanes.map((l) => l.finish(timeoutMs).catch(() => undefined)));
  await new Promise((r) => setTimeout(r, 120));
}

/**
 * The live status line under "Speaking Live" / beside the script: plain text,
 * so the state is never shown by colour alone.
 */
export function transcriptionStatusText(lanes: LinkHealth[], opts: { finishing: boolean; micReady: boolean }): string {
  if (opts.finishing) return "Finishing — waiting for your last words…";
  const h = combineHealth(...lanes);
  switch (h.state) {
    case "lost":
      return "Transcription connection lost. Your recording continues; stop and try again if no words appear.";
    case "reconnecting":
      return "Connection dropped — reconnecting. Keep talking: your speech is kept and sent when it's back.";
    case "slow":
      return `Connection is slow — transcription is about ${Math.max(1, Math.round(h.lagSec))} s behind. Keep talking.`;
    case "connecting":
      return "Connecting to transcription… you can start speaking; nothing is lost.";
    case "live":
      return "Transcribing — detection engines active";
    case "finishing":
      return "Finishing — waiting for your last words…";
    default:
      return opts.micReady ? "Connecting to transcription…" : "Preparing microphone…";
  }
}
