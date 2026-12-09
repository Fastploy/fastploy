import { RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { router } from "./router";
import "@fontsource-variable/geist";
import "@fontsource-variable/geist-mono";
import "./globals.css";

// A chunk of a release that a newer one replaced: the page loads again, as the newer release.
addEventListener("vite:preloadError", () => location.reload());

const container = document.getElementById("root");
if (!container) throw new Error("index.html has no #root.");
createRoot(container).render(
    <StrictMode>
        <RouterProvider router={router} />
    </StrictMode>,
);
