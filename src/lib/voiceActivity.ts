/**
 * Lightweight client-side voice-activity detection for barge-in.
 *
 * This is NOT an ASR model — it's a fast energy/RMS gate that watches the
 * live mic stream. When the customer's audio is playing AND the user starts
 * speaking, we flush the playback queue immediately so the user's voice
 * cuts the customer off without waiting for the server's interruption
 * event. The Gemini session stays open and keeps receiving mic audio.
 */

interface VadState {
  /** Smoothed ambient noise floor (RMS). */
  floor: number;
  /** True when the user is currently "speaking". */
  speaking: boolean;
  /** Frames since the user last crossed above the threshold. */
  sinceSpeech: number;
  /** Loud frames in a row (for the onset requirement). */
  run: number;
}

export interface VoiceActivityOptions {
  /** A frame also needs at least this absolute RMS (0–1) to count as speech.
   *  In a quiet room the floor sinks to ~0.001, and the echo-cancelled
   *  remains of the customer's own voice then crossed 2.2 × floor: six
   *  phantom barge-ins in the 2026-12-16 Closer call (0 with 0.01). */
  minRms?: number;
  /** Loud frames in a row before speech starts (4 × 40 ms ≈ 160 ms). */
  onsetFrames?: number;
}

/** The barge-in gate's settings: checked on the 2026-12-16 call and on
 *  T9 / B2a, where every real speech start still fires. */
export const BARGE_IN_GATE: Required<VoiceActivityOptions> = { minRms: 0.01, onsetFrames: 4 };

const FLOOR_ALPHA = 0.02; // slow EMA of quiet frames
const SPEECH_RATIO = 2.2; // rms must be this × floor to count as speech
const HYST_RATIO = 1.6; // drop below this to exit speech (hysteresis)
const HOLD_FRAMES = 6; // keep "speaking" for ~150ms after the last loud frame

export function createVoiceActivity(opts: VoiceActivityOptions = {}) {
  const minRms = opts.minRms ?? 0;
  const onsetFrames = Math.max(1, opts.onsetFrames ?? 1);
  const state: VadState = { floor: 0.004, speaking: false, sinceSpeech: 0, run: 0 };

  /**
   * Feed one 20ms-ish mic frame. Returns true when the user just STARTED
   * speaking (rising edge) — the exact moment to flush the customer audio.
   */
  const feed = (f32: Float32Array): boolean => {
    // RMS of this frame
    let sumSq = 0;
    for (let i = 0; i < f32.length; i++) {
      sumSq += f32[i] * f32[i];
    }
    const rms = Math.sqrt(sumSq / Math.max(1, f32.length));
    const ratio = rms / Math.max(1e-5, state.floor);

    // Update noise floor only on quiet frames
    if (ratio < 1.2) {
      state.floor = state.floor * (1 - FLOOR_ALPHA) + rms * FLOOR_ALPHA;
      state.floor = Math.max(0.001, state.floor);
    }

    state.run = ratio > SPEECH_RATIO && rms >= minRms ? state.run + 1 : 0;
    let rising = false;
    if (!state.speaking && state.run >= onsetFrames) {
      state.speaking = true;
      state.sinceSpeech = 0;
      rising = true;
    } else if (state.speaking) {
      state.sinceSpeech += 1;
      if (ratio < HYST_RATIO && state.sinceSpeech > HOLD_FRAMES) {
        state.speaking = false;
      }
    }

    return rising;
  };

  const isSpeaking = () => state.speaking;

  const reset = () => {
    state.floor = 0.004;
    state.speaking = false;
    state.sinceSpeech = 0;
    state.run = 0;
  };

  return { feed, isSpeaking, reset };
}
