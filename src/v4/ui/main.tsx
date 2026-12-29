import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./styles.css";
import type { V4Desktop } from "../app/contracts";

declare global {
  interface Window { aivoraV4: V4Desktop }
}

createRoot(document.getElementById("root")!).render(<App />);
