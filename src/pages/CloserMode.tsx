import { Link, useNavigate } from "react-router-dom";
import { motion, AnimatePresence } from "framer-motion";
import { PhoneCall, ChevronRight, ChevronLeft, Package, BarChart3, Check } from "lucide-react";
import { Button } from "../components/ui/Button";
import { Pill } from "../components/ui/Pill";
import { glassClasses } from "../components/ui/GlassPanel";
import { cx, focusRing } from "../components/ui/cx";
import { CALL_TYPES, INTENSITIES, roleCard, type CallType, type Intensity } from "../data/closerPersonas";
import RoleCard from "../components/RoleCard";
import Navbar from "../components/Navbar";
import LiquidBackground from "../components/LiquidBackground";
import ProductRoulette from "../components/ProductRoulette";
import CallScreen from "../components/CallScreen";
import CallAnalysis from "../components/CallAnalysis";
import { useCloserCall } from "../hooks/useCloserCall";

export default function CloserMode() {
  const call = useCloserCall();
  const navigate = useNavigate();

  return (
    <div className="min-h-screen relative overflow-hidden">
      <LiquidBackground />
      <div className="relative z-10">
        <Navbar />

        <main className="pt-24 pb-16 px-4 max-w-3xl mx-auto">
          <div className="mb-8">
            <Link
              to="/dashboard"
              className="inline-flex items-center gap-1 text-xs text-soft-gray/60 hover:text-white transition-colors"
            >
              <ChevronLeft className="w-3.5 h-3.5" />
              Back to Dashboard
            </Link>
          </div>

          <AnimatePresence mode="wait">
            {/* Screen 1 — intro card + START CALL */}
            {call.phase === "idle" && (
              <motion.div
                key="intro"
                initial={{ opacity: 0, y: 24 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, scale: 0.96 }}
                transition={{ duration: 0.45, ease: [0.22, 1, 0.36, 1] }}
                className="flex flex-col items-center justify-center min-h-[60vh]"
              >
                <motion.div
                  animate={{ y: [0, -8, 0] }}
                  transition={{ duration: 4, repeat: Infinity, ease: "easeInOut" }}
                  className="w-20 h-20 rounded-[1.4rem] bg-gradient-to-br from-neon-purple/30 to-electric-violet/30 flex items-center justify-center neon-glow-sm mb-7"
                >
                  <PhoneCall className="w-9 h-9 text-neon-purple" />
                </motion.div>

                <h1 className="font-display text-4xl md:text-5xl font-bold text-white text-glow text-center">
                  Closer Mode
                </h1>
                <p className="text-soft-gray text-center max-w-md mt-4">
                  Practise real phone calls. Sell to a customer who didn't expect you, or be the
                  customer calling a business. They answer, interrupt, and stay in character.
                </p>

                <CallTypePicker value={call.callType} onChange={call.setCallType} />

                {/* Random product (empty until the roulette lands) */}
                {call.callType === "sell" && (
                <div className="mt-6 glass-strong rounded-2xl px-8 py-5 text-center min-w-[16rem] relative overflow-hidden">
                  <div className="absolute -top-10 -right-10 w-32 h-32 rounded-full bg-electric-violet/15 blur-3xl pointer-events-none" />
                  <div className="flex items-center justify-center gap-2 text-[10px] uppercase tracking-[0.3em] text-soft-gray/50 mb-2">
                    <Package className="w-3 h-3" />
                    Random product
                  </div>
                  <p className="font-heading text-2xl font-bold text-white">
                    {call.context ? call.context.product : "—"}
                  </p>
                </div>
                )}

                <CallSettings
                  intensity={call.intensity}
                  onIntensity={call.setIntensity}
                  patient={call.patientListener}
                  onPatient={call.setPatientListener}
                  callType={call.callType}
                />

                <Button variant="primary" size="lg" onClick={call.beginRoulette} className="group mt-8">
                  {call.callType === "sell" ? "Pick a product" : "Pick a call"}
                  <ChevronRight className="w-5 h-5 group-hover:translate-x-1 transition-transform" aria-hidden="true" />
                </Button>

                <div className="mt-8 flex flex-wrap justify-center gap-2 max-w-md">
                  {(call.callType === "sell"
                    ? ["Random product", "Role card before you dial", "2-minute cap", "Full sales report"]
                    : ["Booking, bank, return, doctor, support", "Role card before you dial", "2-minute cap"]
                  ).map((f) => (
                    <span key={f} className="text-[10px] px-2.5 py-1 rounded-full bg-white/5 text-soft-gray/60">
                      {f}
                    </span>
                  ))}
                </div>
              </motion.div>
            )}

            {/* Screen 2 — product roulette */}
            {call.phase === "roulette" && (
              <motion.div
                key="roulette"
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                transition={{ duration: 0.3 }}
              >
                <ProductRoulette onLand={call.onRouletteLand} />
              </motion.div>
            )}

            {/* Screen 2b — the role card: who picks up, who you are */}
            {call.phase === "brief" && call.context && (() => {
              const card = roleCard(call.context);
              return card ? (
                <RoleCard
                  card={card}
                  title={call.context.callType === "customer" ? `Call ${call.context.product}` : `Sell a ${call.context.product.toLowerCase()}`}
                  onCall={call.placeCall}
                  onAnother={call.anotherCall}
                  onBack={call.reset}
                />
              ) : null;
            })()}

            {/* Screen 3 — the phone call */}
            {(call.phase === "ringing" ||
              call.phase === "connecting" ||
              call.phase === "live" ||
              call.phase === "ending" ||
              call.phase === "error") &&
              call.context && (
                <CallScreen
                  key="call"
                  phase={call.phase}
                  liveState={call.liveState}
                  context={call.context}
                  elapsed={call.elapsed}
                  transcript={call.transcript}
                  customerPartial={call.customerPartial}
                  userPartial={call.userPartial}
                  customerSpeaking={call.customerSpeaking}
                  speakingLevel={call.speakingLevel}
                  interruptedAt={call.interruptedAt}
                  liveError={call.liveError}
                  micMissing={call.micMissing}
                  sttNote={call.sttNote}
                  liveStatus={call.liveStatus}
                  onEnd={call.endCallByUser}
                  onDone={call.finishMyTurn}
                  techNote={call.techNote}
                  lastLatency={call.lastLatency}
                />
              )}

            {/* Screen 4 — analysis */}
            {call.phase === "ended" && call.context && (
              <CallAnalysis
                key="analysis"
                report={call.report}
                loading={call.reportLoading}
                error={call.reportError}
                context={call.context}
                transcript={call.transcript}
                outcome={call.outcome}
                durationSec={call.elapsed}
                onNewCall={call.reset}
                onDashboard={() => {
                  window.location.href = "/dashboard";
                }}
              />
            )}

            {/* Speech analysis entry — the SAME Free Speech analysis
                experience, available after the call ends (nothing was shown
                during the call; the hidden pipeline collected it). */}
            {call.phase === "ended" &&
              call.context &&
              call.speechPayload && (
                <motion.div
                  initial={{ opacity: 0, y: 16 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ duration: 0.4, delay: 0.1 }}
                  className="glass rounded-2xl p-5 mt-5 border border-neon-purple/10 text-center"
                >
                  <BarChart3 className="w-5 h-5 text-neon-purple mx-auto mb-2" />
                  <p className="font-heading text-sm font-semibold text-white">
                    Your Speech Analysis
                  </p>
                  <p className="text-xs text-soft-gray/60 mt-1 max-w-sm mx-auto">
                    While you were on the call, BOLO ran the same disfluency
                    detection as Free Practice in the background. Review your
                    stutters, fillers, transcript and purple annotations now.
                  </p>
                  <button
                    onClick={() =>
                      navigate("/analysis", { state: call.speechPayload })
                    }
                    className="mt-4 inline-flex items-center gap-2 bg-primary hover:bg-primary-hover text-white text-sm font-medium px-6 py-2.5 rounded-full transition-all duration-200 active:scale-[0.97] neon-glow cursor-pointer"
                  >
                    View Full Analysis
                    <ChevronRight className="w-4 h-4" />
                  </button>
                </motion.div>
              )}
          </AnimatePresence>
        </main>
      </div>
    </div>
  );
}

const INTENSITY_ORDER: Intensity[] = ["patient", "realistic", "tough"];
const CALL_TYPE_ORDER: CallType[] = ["sell", "customer"];
const STAFF_HINTS: Record<Intensity, string> = {
  patient: "Kind staff who wait while you talk",
  realistic: "An ordinary busy day at work",
  tough: "Rushed, short or by-the-rules staff",
};

/** Which side of the call you're on. Remembered on this device. */
function CallTypePicker({ value, onChange }: { value: CallType; onChange: (v: CallType) => void }) {
  return (
    <div role="radiogroup" aria-label="Call type" className="mt-8 w-full max-w-md grid grid-cols-2 gap-2">
      {CALL_TYPE_ORDER.map((k) => {
        const on = k === value;
        return (
          <button
            key={k}
            type="button"
            role="radio"
            aria-checked={on}
            onClick={() => onChange(k)}
            className={cx(
              glassClasses(on ? "strong" : "regular", "card"),
              "min-h-11 px-3 py-3 flex flex-col items-start gap-1 text-left cursor-pointer",
              focusRing
            )}
          >
            <span className="text-sm font-medium text-white">{CALL_TYPES[k].label}</span>
            <span className="text-caption text-soft-gray/60">{CALL_TYPES[k].hint}</span>
            {on && (
              <Pill tone="selected" icon={<Check className="w-3 h-3" aria-hidden="true" />} className="mt-auto">
                Selected
              </Pill>
            )}
          </button>
        );
      })}
    </div>
  );
}

/** Before the call: how hard the customer is, and whether they wait through
 *  pauses. Both are remembered on this device. */
function CallSettings({
  intensity,
  onIntensity,
  patient,
  onPatient,
  callType,
}: {
  intensity: Intensity;
  onIntensity: (v: Intensity) => void;
  patient: boolean;
  onPatient: (v: boolean) => void;
  callType: CallType;
}) {
  // the same three levels, said about whoever picks up
  const hint = (k: Intensity) => (callType === "sell" ? INTENSITIES[k].hint : STAFF_HINTS[k]);
  const them = callType === "sell" ? "The customer" : "The person who answers";
  return (
    <div className="mt-8 w-full max-w-md flex flex-col gap-3">
      <div role="radiogroup" aria-label="How they treat you" className="grid grid-cols-3 gap-2">
        {INTENSITY_ORDER.map((k) => {
          const on = k === intensity;
          return (
            <button
              key={k}
              type="button"
              role="radio"
              aria-checked={on}
              onClick={() => onIntensity(k)}
              className={cx(
                glassClasses(on ? "strong" : "regular", "card"),
                "min-h-11 px-3 py-3 flex flex-col items-start gap-1 text-left cursor-pointer",
                focusRing
              )}
            >
              <span className="text-sm font-medium text-white">{INTENSITIES[k].label}</span>
              <span className="text-caption text-soft-gray/60">{hint(k)}</span>
              {on && (
                <Pill tone="selected" icon={<Check className="w-3 h-3" aria-hidden="true" />} className="mt-auto">
                  Selected
                </Pill>
              )}
            </button>
          );
        })}
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={patient}
        onClick={() => onPatient(!patient)}
        className={cx(
          glassClasses("regular", "card"),
          "min-h-11 px-4 py-3 flex items-center justify-between gap-3 text-left cursor-pointer",
          focusRing
        )}
      >
        <span className="flex flex-col">
          <span className="text-sm text-white">Patient listener</span>
          <span className="text-caption text-soft-gray/60">
            {them} waits through pauses and blocks. Press “I’m done” to hand over sooner.
          </span>
        </span>
        <Pill tone={patient ? "selected" : "neutral"} icon={patient ? <Check className="w-3 h-3" aria-hidden="true" /> : null}>
          {patient ? "On" : "Off"}
        </Pill>
      </button>
    </div>
  );
}
