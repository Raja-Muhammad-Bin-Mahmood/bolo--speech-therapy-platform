import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import App from "./App";
import { applyDisplayPrefs, getDisplayPrefs } from "./lib/displayPrefs";

// Apply saved display preferences before the first paint.
applyDisplayPrefs(getDisplayPrefs());

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>
);
