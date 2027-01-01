// Runs in an iframe with a CSP of its own, because the Control UI shell's CSP blocks the Anam SDK.
import { wrap } from "comlink";
import { createRoot } from "react-dom/client";
import type { Host } from "../host.js";
import { App } from "./server-app.js";

addEventListener("message", function connect({ source, origin, ports: [port] }) {
  if (source !== window.parent || origin !== location.origin || !port) return;
  removeEventListener("message", connect);
  const host = wrap<Host>(port);
  // React takes the whole page away after an error, and on a phone there is no console to read.
  const onUncaughtError = (error: unknown) => {
    document.body.textContent = `The call screen could not start: ${String(error)}`;
    void host.log(`the call screen broke: ${String(error)}`);
  };
  createRoot(document.getElementById("root")!, { onUncaughtError }).render(<App host={host} />);
});
