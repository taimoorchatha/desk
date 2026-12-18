import { createRoot } from "react-dom/client";
import { App } from "./app.tsx";
import { unregisterDisabledPackages } from "./disabled-packages.ts";
import { isFramed } from "./framed.ts";
import { startPageMetrics } from "./page-metrics.ts";
import { takeSessionTokenFromUrl } from "./session.ts";
import { connectLive } from "./socket.ts";
import { createStore } from "./store.ts";

const root = document.getElementById("root")!;
if (isFramed(window)) {
  root.textContent = "desk can't be shown inside another page.";
} else {
  void start();
}

async function start() {
  const store = createStore();
  // At localhost the page only links to 127.0.0.1 (app.tsx): whoever answers
  // there may not be desk, so it is asked nothing, not even for settings.
  if (location.hostname === "localhost") {
    createRoot(root).render(<App store={store} />);
    return;
  }
  // Before the socket, the settings fetch or the first render makes a request,
  // so each carries the token a sign-in link brought, once desk accepted it.
  await takeSessionTokenFromUrl();
  startPageMetrics();
  connectLive(`ws://${location.host}/api/live`, store);
  // Importing App registered every package; the ones the owner turned off leave first.
  await unregisterDisabledPackages();
  createRoot(root).render(<App store={store} />);
}
