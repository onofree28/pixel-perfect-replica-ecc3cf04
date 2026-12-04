import React from "react";
import { createRoot } from "react-dom/client";
import { Assistant } from "../src/extension/Assistant";
import "../src/styles.css";

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <Assistant />
  </React.StrictMode>,
);
