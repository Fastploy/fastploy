import { Navigate } from "@tanstack/react-router";
import { parseSearch } from "@/web/router-search";

/** Replaces the page with a path of the dashboard written as a URL, such as `/projects` or `/p-1/e-1/a-1?logs=d-1`. */
export function ProjectRedirect({ href }: { href: string }) {
    const url = new URL(href, "http://dashboard.invalid");
    return <Navigate to={url.pathname} search={parseSearch(url.search)} replace />;
}
