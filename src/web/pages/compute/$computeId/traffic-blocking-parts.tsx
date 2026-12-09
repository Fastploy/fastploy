import type { TrafficBlockingView } from "@/shared/model/traffic-blocking.model";

/** Why a block may not be in force yet: the lockdown is off, or a Server's Agent is too old to block. */
export function BlockingNotices({ view }: { view: Pick<TrafficBlockingView, "lockdownOff" | "outdatedServers"> }) {
    if (!view.lockdownOff && view.outdatedServers.length === 0) return null;
    return (
        <div className="space-y-2">
            {view.lockdownOff && (
                <p className="rounded-md bg-warning/12 px-3 py-2 text-copy-13 text-warning">
                    Lockdown is off, so the Servers block nothing. Turn on a lockdown to block visitors.
                </p>
            )}
            {view.outdatedServers.length > 0 && (
                <p className="rounded-md bg-warning/12 px-3 py-2 text-copy-13 text-warning">
                    Update the Server Agent on {view.outdatedServers.join(", ")}: blocking starts there once managed
                    maintenance updates it.
                </p>
            )}
        </div>
    );
}

/** DB-IP Lite is licensed CC BY 4.0, which asks for this credit wherever its data shows. */
export function DbIpCredit({ month }: { month: string | null }) {
    return (
        <p className="text-copy-13 text-muted-foreground">
            <a
                href="https://db-ip.com"
                target="_blank"
                rel="noreferrer"
                className="text-foreground underline-offset-4 hover:underline"
            >
                IP data by DB-IP
            </a>
            , licensed CC BY 4.0{month ? `, ${month} edition` : ""}. Fastploy refreshes it monthly.
        </p>
    );
}

/** A blank stretch of the world with a single quiet dot: nobody has been turned away yet. */
export function NothingBlockedIllustration() {
    return (
        <svg viewBox="0 0 160 72" className="h-16 w-36 text-muted-foreground" aria-hidden="true" fill="none">
            <path
                d="M8 44c14-10 28-14 42-12s22 10 36 10 26-12 40-14 20 2 26 6"
                className="stroke-border"
                strokeWidth="1.5"
            />
            <path
                d="M14 56c18-6 34-6 50-2s30 6 46 2 30-8 40-6"
                className="stroke-border"
                strokeWidth="1.5"
                strokeDasharray="3 4"
            />
            <circle cx="80" cy="26" r="9" className="stroke-current" strokeWidth="1.5" />
            <path
                d="M74 26l4 4 8-8"
                className="stroke-success"
                strokeWidth="1.75"
                strokeLinecap="round"
                strokeLinejoin="round"
            />
        </svg>
    );
}

/** Visitors reach the Server only through Cloudflare's edge; the direct path is cut. */
export function CloudflareOnlyIllustration() {
    return (
        <svg viewBox="0 0 240 88" className="h-20 w-full max-w-60 text-muted-foreground" aria-hidden="true" fill="none">
            <circle cx="22" cy="44" r="10" className="stroke-current" strokeWidth="1.5" />
            <path d="M14 56c2-6 14-6 16 0" className="stroke-current" strokeWidth="1.5" />
            <path d="M34 36C60 18 84 14 100 18" className="stroke-info" strokeWidth="1.5" strokeLinecap="round" />
            <path
                d="M98 22c0-7 6-12 13-12 5 0 9 3 11 7 1-1 3-1 4-1 5 0 9 4 9 9h1c4 0 7 3 7 7s-3 7-7 7h-38c-5 0-9-4-9-9 0-4 4-8 9-8z"
                className="stroke-current"
                strokeWidth="1.5"
            />
            <path d="M144 26c24 2 40 8 56 16" className="stroke-info" strokeWidth="1.5" strokeLinecap="round" />
            <path d="M34 50c40 10 100 14 162 2" className="stroke-border" strokeWidth="1.5" strokeDasharray="3 4" />
            <path d="M110 54l8 8m0-8l-8 8" className="stroke-danger" strokeWidth="1.75" strokeLinecap="round" />
            <rect x="202" y="30" width="28" height="30" rx="3" className="stroke-current" strokeWidth="1.5" />
            <path d="M208 40h16M208 48h16" className="stroke-current" strokeWidth="1.5" strokeLinecap="round" />
        </svg>
    );
}
