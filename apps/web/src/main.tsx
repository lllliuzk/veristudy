import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "katex/dist/katex.min.css";

import { App } from "./App";
import { applyThemeToDocument, readStoredTheme, resolveTheme } from "./theme";
import "./styles.css";

applyThemeToDocument(resolveTheme(readStoredTheme()));

const container = document.getElementById("root");
if (!container) {
  throw new Error("找不到 #root 挂载点。");
}

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
