import { lazy, Suspense } from "react";
import { BrowserRouter, Routes, Route, Navigate } from "react-router-dom";
import { MotionConfig } from "framer-motion";
import { AuthProvider } from "./context/AuthContext";
import { EvidenceTuningProvider } from "./context/EvidenceTuningContext";
import Welcome from "./pages/Welcome";
import Dashboard from "./pages/Dashboard";
import RecordingSession from "./pages/RecordingSession";
import SessionScript from "./pages/SessionScript";
import CloserMode from "./pages/CloserMode";
import Analysis from "./pages/Analysis";
import Training from "./pages/Training";
import PageTransition from "./components/PageTransition";
import DevTuningPanel from "./components/DevTuningPanel";
import { useDisplayPrefs } from "./lib/displayPrefs";

// Dev-only ground-truth labelling for debug recordings (not in production builds).
const LabelRecording = import.meta.env.DEV ? lazy(() => import("./pages/debug/LabelRecording")) : null;
// Dev-only: open the review screen for a saved debug recording.
const ReviewRecording = import.meta.env.DEV ? lazy(() => import("./pages/debug/ReviewRecording")) : null;

export default function App() {
  // Reduced motion: the OS setting ("user") unless Bolo's own toggle forces it.
  const [prefs] = useDisplayPrefs();
  return (
    <MotionConfig reducedMotion={prefs.reduceMotion ? "always" : "user"}>
    <AuthProvider>
      <EvidenceTuningProvider>
        <BrowserRouter>
          <PageTransition>
            <Routes>
              <Route path="/" element={<Welcome />} />
              <Route path="/dashboard" element={<Dashboard />} />
              <Route path="/session" element={<RecordingSession />} />
              <Route path="/session/script" element={<SessionScript />} />
              <Route path="/closer" element={<CloserMode />} />
              <Route path="/analysis" element={<Analysis />} />
              <Route path="/training" element={<Training />} />
              {LabelRecording && (
                <Route
                  path="/debug/label"
                  element={
                    <Suspense fallback={null}>
                      <LabelRecording />
                    </Suspense>
                  }
                />
              )}
              {ReviewRecording && (
                <Route
                  path="/debug/review"
                  element={
                    <Suspense fallback={null}>
                      <ReviewRecording />
                    </Suspense>
                  }
                />
              )}
              <Route path="*" element={<Navigate to="/" replace />} />
            </Routes>
          </PageTransition>
        </BrowserRouter>
        {/* Hidden developer panel — Ctrl+Shift+D (global, every mode) */}
        <DevTuningPanel />
      </EvidenceTuningProvider>
    </AuthProvider>
    </MotionConfig>
  );
}