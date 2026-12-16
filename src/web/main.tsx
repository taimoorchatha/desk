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
  // At localhost the page only links to 127.0.0.1 (app.tsx): whoever answers
  // there may not be desk, so it is asked nothing.
  if (location.hostname !== "localhost") connectLive(`ws://${location.host}/api/live`, store);
  createRoot(root).render(<App store={store} />);
}
