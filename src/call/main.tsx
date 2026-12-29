// Runs in an iframe with a CSP of its own, because the Control UI shell's CSP blocks the Anam SDK.
import { wrap } from "comlink";
import { createRoot } from "react-dom/client";
import type { Host } from "../host.js";
import { App } from "./app.js";

addEventListener("message", function connect({ source, origin, ports: [port] }) {
  if (source !== window.parent || origin !== location.origin || !port) return;
  removeEventListener("message", connect);
  createRoot(document.getElementById("root")!).render(<App host={wrap<Host>(port)} />);
});
