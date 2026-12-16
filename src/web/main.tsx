import { createRoot } from "react-dom/client";
import { App } from "./app.tsx";
import { isFramed } from "./framed.ts";
import { connectLive } from "./socket.ts";
import { createStore } from "./store.ts";

const root = document.getElementById("root")!;
if (isFramed(window)) {
  root.textContent = "desk can't be shown inside another page.";
} else {
  const store = createStore();
  connectLive(`ws://${location.host}/api/live`, store);
  createRoot(root).render(<App store={store} />);
}
