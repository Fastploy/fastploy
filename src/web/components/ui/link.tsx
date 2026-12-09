import { type LinkComponentProps, Link as RouterLink } from "@tanstack/react-router";
import { parseSearch } from "@/web/router-search";

type LinkProps = Omit<LinkComponentProps<"a">, "to" | "search" | "hash" | "href"> & {
    /** A path in the dashboard, with its query and fragment, such as `/compute/c-1?tab=servers`; or an absolute URL. */
    href: string;
};

const ORIGIN = "http://dashboard.invalid";

/**
 * A link written as a URL, as the dashboard builds its links: the router navigates to a path in the dashboard without
 * loading the page again, and an absolute URL to another site is an ordinary link.
 */
export function Link({ href, ...props }: LinkProps) {
    const url = new URL(href, ORIGIN);
    if (url.origin !== ORIGIN) return <a href={href} {...(props as React.ComponentProps<"a">)} />;
    return (
        <RouterLink
            {...props}
            to={url.pathname}
            search={parseSearch(url.search)}
            hash={url.hash ? url.hash.slice(1) : undefined}
        />
    );
}
