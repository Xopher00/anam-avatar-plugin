// Runs in an iframe with a CSP of its own, because the Control UI shell's CSP blocks the Anam SDK.
import { windowEndpoint, wrap } from "comlink";
import { createRoot } from "react-dom/client";
import type { Host } from "../host.js";
import { App } from "./app.js";

// `frame-ancestors 'self'` lets only OpenClaw's own page hold this one.
const host = wrap<Host>(windowEndpoint(window.parent, window, location.origin));
createRoot(document.getElementById("root")!).render(<App host={host} />);
