import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import App from "./App";
import { applyDisplayPrefs, getDisplayPrefs } from "./lib/displayPrefs";
import { installReplay, replayConfig } from "./lib/debug/replay";

// Apply saved display preferences before the first paint.
applyDisplayPrefs(getDisplayPrefs());

function render() {
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <App />
    </StrictMode>
  );
}

// Dev-only: ?debug=1&replay=<id> swaps the mic (and, by default, the
// provider sockets) for a saved recording before anything mounts.
const replay = replayConfig();
if (replay) {
  installReplay(replay).then(render, (err) => {
    console.error("[BOLO·replay] could not load the recording:", err);
    render();
  });
} else {
  render();
}
