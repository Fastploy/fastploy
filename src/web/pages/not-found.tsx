import { IconArrowLeft, IconSearchFilled } from "@tabler/icons-react";
import { useLocation } from "@tanstack/react-router";
import { appContracts } from "@/shared/contracts/app";
import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import { Button } from "@/web/components/ui/button";
import { Kbd } from "@/web/components/ui/kbd";
import { Link } from "@/web/components/ui/link";
import { useApiQuery } from "@/web/lib/api/use-api";
import { useCommandPalette } from "@/web/lib/states/zustand.states";

const CRUMBS = [{ name: "Not found" }];

/**
 * A page that is not here, such as a Project that was deleted or belongs to another Organization (the design's
 * 404.html): a node whose link is cut, the path asked for, a search, and the way back.
 */
export default function NotFound() {
    const pathname = useLocation({ select: (location) => location.pathname });
    // The palette is the sidebar's, there for someone in an Organization.
    const { data: me } = useApiQuery(appContracts.getMe, {}, { retry: false });
    const openPalette = useCommandPalette((state) => state.setOpen);
    return (
        <div className="pb-nf">
            <BreadcrumbSetter items={CRUMBS} />
            <div className="pb-nf-inner">
                <svg className="pb-nf-art" viewBox="0 0 280 120" role="img" aria-label="A page whose link is cut off">
                    <rect className="pb-nf-node" x="24" y="38" width="84" height="44" rx="10" />
                    <rect className="pb-nf-glyph" x="36" y="52" width="16" height="16" rx="4" />
                    <rect className="pb-nf-glyph" x="58" y="54" width="38" height="5" rx="2.5" opacity=".7" />
                    <rect className="pb-nf-glyph" x="58" y="63" width="24" height="4" rx="2" opacity=".4" />
                    <path className="pb-nf-edge" d="M108 60 H150" />
                    <path className="pb-nf-cut" d="M150 52 L156 68" />
                    <path className="pb-nf-cut" d="M158 52 L164 68" />
                    <rect className="pb-nf-lost" x="176" y="38" width="84" height="44" rx="10" />
                    <text x="218" y="65" textAnchor="middle">
                        ?
                    </text>
                </svg>
                <span className="pb-nf-code">404</span>
                <h1>This page isn't here</h1>
                <p>
                    Nothing lives at <span className="pb-nf-path">{pathname}</span>. It may have been renamed or
                    deleted.
                </p>
                {me?.organization && (
                    <div className="pb-nf-search">
                        <button
                            type="button"
                            className="sb-search focus-visible:focus-ring"
                            onClick={() => openPalette(true)}
                        >
                            <IconSearchFilled aria-hidden="true" />
                            <span className="label">Search Apps, Projects and pages</span>
                            <Kbd>⌘K</Kbd>
                        </button>
                    </div>
                )}
                <div className="pb-nf-actions">
                    <Button asChild>
                        <Link href="/">
                            <IconArrowLeft aria-hidden="true" />
                            Back to Overview
                        </Link>
                    </Button>
                    <Button variant="ghost" asChild>
                        <Link href="/projects">Projects</Link>
                    </Button>
                    <Button variant="ghost" asChild>
                        <Link href="/docs">Docs</Link>
                    </Button>
                </div>
            </div>
        </div>
    );
}
