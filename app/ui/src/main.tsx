import { ErrorArea } from "./kit/ErrorArea";
import { RecoveryPage } from "./project/RecoveryPage";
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

  // ErrorArea reports only the area. React's default logger includes the raw exception.
  const root = createRoot(document.getElementById("root")!, import.meta.env.PROD ? { onCaughtError: () => {} } : {});
  let attempt = 0;
  const draw = () => root.render(
    <StrictMode>
      <ErrorArea name="the workspace" key={attempt} fallback={<RecoveryPage reload={() => { attempt++; draw(); }} />}>
        <KitProvider><App resume={attempt > 0} /></KitProvider>
      </ErrorArea>
    </StrictMode>,
  );
  draw();
});
