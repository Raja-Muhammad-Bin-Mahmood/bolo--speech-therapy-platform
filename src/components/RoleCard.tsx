import { motion } from "framer-motion";
import { Phone, Shuffle, ChevronLeft } from "lucide-react";
import { Button } from "./ui/Button";
import { glassClasses } from "./ui/GlassPanel";
import { cx } from "./ui/cx";
import type { RoleCard as RoleCardData } from "../data/closerPersonas";

/**
 * Before dialling: who picks up, who you are, what the call is about and
 * what a good outcome is. The same card is in the AI's prompt; neither side
 * changes role during the call. Reading content, so it sits on a quiet
 * surface inside the glass.
 */
export default function RoleCard({
  card,
  title,
  onCall,
  onAnother,
  onBack,
}: {
  card: RoleCardData;
  title: string;
  onCall: () => void;
  onAnother: () => void;
  onBack: () => void;
}) {
  const them = card.them;
  return (
    <motion.section
      key="brief"
      initial={{ opacity: 0, y: 16 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0 }}
      transition={{ duration: 0.35, ease: [0.22, 1, 0.36, 1] }}
      aria-labelledby="role-card-title"
      data-testid="role-card"
      className={cx(glassClasses("regular", "panel"), "p-5 md:p-6")}
    >
      <p className="text-caption text-soft-gray/60">{card.callType === "sell" ? "You sell" : "You're the customer"}</p>
      <h1 id="role-card-title" className="font-heading text-2xl font-bold text-white mt-1">
        {title}
      </h1>

      <div className="mt-5 grid gap-3 md:grid-cols-2">
        <div className="rounded-tile bg-white/5 p-4">
          <h2 className="text-xs font-medium text-soft-gray">Who picks up</h2>
          <p className="mt-1 text-lg font-semibold text-white">{them.name}</p>
          <p className="text-sm text-white/90">{them.who}</p>
          <dl className="mt-3 space-y-2 text-sm">
            <div>
              <dt className="text-caption text-soft-gray/60">Their life</dt>
              <dd className="text-white/90 leading-relaxed">{them.backstory}</dd>
            </div>
            <div>
              <dt className="text-caption text-soft-gray/60">Right now</dt>
              <dd className="text-white/90">{them.mood}</dd>
            </div>
            <div>
              <dt className="text-caption text-soft-gray/60">What they want</dt>
              <dd className="text-white/90">{them.wants}</dd>
            </div>
          </dl>
        </div>
        <div className="rounded-tile bg-white/5 p-4">
          <h2 className="text-xs font-medium text-soft-gray">You</h2>
          <p className="mt-1 text-sm text-white/90 leading-relaxed">{card.you}</p>
          <dl className="mt-3 space-y-2 text-sm">
            <div>
              <dt className="text-caption text-soft-gray/60">The call is about</dt>
              <dd className="text-white/90">{card.about}</dd>
            </div>
            <div>
              <dt className="text-caption text-soft-gray/60">A good outcome</dt>
              <dd className="text-white/90">{card.goodOutcome}</dd>
            </div>
          </dl>
        </div>
      </div>

      <p className="mt-4 text-caption text-soft-gray/60">
        {them.name} answers first and stays in this role for the whole call, whatever you say.
      </p>

      <div className="mt-5 flex flex-wrap items-center gap-2">
        <Button variant="primary" size="lg" onClick={onCall}>
          <Phone className="w-5 h-5" aria-hidden="true" />
          Call {them.name}
        </Button>
        <Button variant="glass" size="md" className="min-h-11" onClick={onAnother}>
          <Shuffle className="w-4 h-4" aria-hidden="true" />
          Another call
        </Button>
        <Button variant="ghost" size="md" className="min-h-11" onClick={onBack}>
          <ChevronLeft className="w-4 h-4" aria-hidden="true" />
          Back
        </Button>
      </div>
    </motion.section>
  );
}
