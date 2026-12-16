import { Navigate } from "@tanstack/react-router";
import { useMemo } from "react";
import { parseSearch } from "@/web/router-search";

/**
 * Replaces the page with a path of the dashboard written as a URL, such as `/projects` or `/p-1/e-1/a-1?logs=d-1`.
 * `Navigate` navigates again each time it renders with new props, and the page re-renders while the next one loads,
 * so the element is kept for its URL: the redirect navigates once.
 */
export function ProjectRedirect({ href }: { href: string }) {
    return useMemo(() => {
        const url = new URL(href, "http://dashboard.invalid");
        return <Navigate to={url.pathname} search={parseSearch(url.search)} replace />;
    }, [href]);
}
