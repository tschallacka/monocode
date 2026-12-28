import "./native";
import React from "react";
import ReactDOM from "react-dom/client";
import {
  applyThemePreference,
  watchSystemColorScheme,
} from "../../../src/features/settings/model/appearance";
import { client } from "./client";
import { Panel } from "./Panel";
import "../../../src/styles/index.css";

applyThemePreference("system");
watchSystemColorScheme();
void client.start();
ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <Panel />
  </React.StrictMode>,
);
