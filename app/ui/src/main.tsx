import "@fontsource-variable/manrope";
import "./theme/styles";
import "./app.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { KitProvider } from "./kit/KitProvider";
import { App } from "./App";
import { initializeTheme } from "./theme/bootstrap";
import { waitForStartupStyles } from "./theme/waitForStartupStyles";

void waitForStartupStyles(document, window).then(() => {
  initializeTheme();

  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <KitProvider><App /></KitProvider>
    </StrictMode>,
  );
});
