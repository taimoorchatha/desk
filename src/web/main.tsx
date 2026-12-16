import { createRoot } from "react-dom/client";
import { App } from "./app.tsx";
import { connectLive } from "./socket.ts";
import { createStore } from "./store.ts";

const store = createStore();
connectLive(`ws://${location.host}/api/live`, store);
createRoot(document.getElementById("root")!).render(<App store={store} />);
