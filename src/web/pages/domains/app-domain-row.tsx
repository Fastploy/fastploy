import {
    IconAlertTriangleFilled,
    IconExternalLinkFilled,
    IconHourglassFilled,
    IconLockFilled,
    IconPlayerPauseFilled,
    IconSettingsFilled,
} from "@tabler/icons-react";
import type { ReactNode } from "react";
import type { AppDomainRow } from "@/shared/contracts/app/domains";
import { CopyButton } from "@/web/components/custom/copy-button";
import { ProductIcon } from "@/web/components/custom/product-icons";
import { Button } from "@/web/components/ui/button";
import { Link } from "@/web/components/ui/link";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/web/components/ui/tooltip";
import { AppDomainStatus } from "./domain-status";
import { networkingPath, type Place } from "./domains-view.utils";

/** The App an App domain reaches, in its Project and Environment, linking to where its domains are set. */
export function AppTarget({ app, place }: { app: AppDomainRow["app"]; place: Place | undefined }) {
    return (
        <span className="dom-to">
            <Link href={networkingPath(app)} title={`${app.name}'s Networking settings`}>
                <span className="mark sm">
                    <ProductIcon.app aria-hidden />
                </span>
                <span className="truncate">
                    <span className="dom-app">{app.name}</span>
                    {place && (
                        <span className="text-ink-3">
                            {" "}
                            · {place.project} · {place.environment}
                        </span>
                    )}
                </span>
            </Link>
        </span>
    );
}

function AddressIcon({ status }: { status: string }) {
    if (status === "ACTIVE") return <IconLockFilled aria-hidden />;
    if (status === "ERROR") return <IconAlertTriangleFilled aria-hidden />;
    if (status === "APP_STOPPED") return <IconPlayerPauseFilled aria-hidden />;
    return <IconHourglassFilled aria-hidden />;
}

function RowIconLink({
    href,
    label,
    external,
    children,
}: {
    href: string;
    label: string;
    external?: boolean;
    children: ReactNode;
}) {
    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <Button asChild variant="ghost" size="icon" className="xs">
                    <Link
                        href={href}
                        aria-label={label}
                        {...(external && { target: "_blank", rel: "noopener noreferrer" })}
                    >
                        {children}
                    </Link>
                </Button>
            </TooltipTrigger>
            <TooltipContent>{label}</TooltipContent>
        </Tooltip>
    );
}

/**
 * One App domain in the list: its address, the App it reaches, where it stands, and why when it needs attention. Its
 * actions copy or visit the address, or open the App's Networking settings, where it is changed.
 */
export function AppDomainLine({ appDomain, place }: { appDomain: AppDomainRow; place: Place | undefined }) {
    const url = `https://${appDomain.address}`;
    const why = appDomain.status === "ERROR" ? appDomain.statusMessage?.split("\n")[0] : undefined;
    return (
        <div className="row dom-ad">
            <span className="dom-addr">
                <AddressIcon status={appDomain.status} />
                <span className="truncate font-mono" title={appDomain.address}>
                    {appDomain.address}
                </span>
            </span>
            <AppTarget app={appDomain.app} place={place} />
            <span className="dom-st">
                <AppDomainStatus status={appDomain.status} />
            </span>
            <span className="row-actions">
                <CopyButton value={url} label={`URL of ${appDomain.address}`} className="size-6" />
                {appDomain.status === "ACTIVE" && (
                    <RowIconLink href={url} label={`Visit ${appDomain.address}`} external>
                        <IconExternalLinkFilled />
                    </RowIconLink>
                )}
                <RowIconLink
                    href={networkingPath(appDomain.app)}
                    label={`Networking settings of ${appDomain.app.name}`}
                >
                    <IconSettingsFilled />
                </RowIconLink>
            </span>
            {why && <p className="dom-why">{why}</p>}
        </div>
    );
}
