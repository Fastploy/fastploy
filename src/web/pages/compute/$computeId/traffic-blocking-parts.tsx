import { IconAlertTriangleFilled } from "@tabler/icons-react";
import type { TrafficBlockingView } from "@/shared/model/traffic-blocking.model";

/** Why a block may not be in force yet: the lockdown is off, or a Server's Agent is too old to block. */
export function BlockingNotices({ view }: { view: Pick<TrafficBlockingView, "lockdownOff" | "outdatedServers"> }) {
    if (!view.lockdownOff && view.outdatedServers.length === 0) return null;
    return (
        <>
            {view.lockdownOff && (
                <p className="cp-off-note">
                    <IconAlertTriangleFilled className="text-warn-text" aria-hidden="true" />
                    Lockdown is off, so the Servers block nothing. Turn on a lockdown to block visitors.
                </p>
            )}
            {view.outdatedServers.length > 0 && (
                <p className="cp-off-note">
                    <IconAlertTriangleFilled className="text-warn-text" aria-hidden="true" />
                    Update the Server Agent on {view.outdatedServers.join(", ")}: blocking starts there once managed
                    maintenance updates it.
                </p>
            )}
        </>
    );
}

/** DB-IP Lite is licensed CC BY 4.0, which asks for this credit wherever its data shows. */
export function DbIpCredit({ month }: { month: string | null }) {
    return (
        <span className="cp-credit">
            <a href="https://db-ip.com" target="_blank" rel="noreferrer">
                IP data by DB-IP
            </a>
            , CC BY 4.0{month ? `, ${month} edition` : ""}
        </span>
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
