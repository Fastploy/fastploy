import { RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { router } from "./router";
import "./globals.css";

// TanStack Router retries a missing route module once when it renders. A speculative preload must never reload a form.
const container = document.getElementById("root");
if (!container) throw new Error("index.html has no #root.");
createRoot(container).render(
    <StrictMode>
        <RouterProvider router={router} />
    </StrictMode>,
);
