import { Outlet, useLocation, useMatches, useRouteContext } from "@tanstack/react-router";
import { Suspense } from "react";
import AppLiveStatusProvider from "@/web/components/custom/app-live-status-provider";
import { ConfirmDialog } from "@/web/components/custom/confirm-dialog";
import DeploymentActivityWatcher from "@/web/components/custom/deployment-activity-panel";
import { GenericDialog } from "@/web/components/custom/generic-dialog";
import { InputDialog } from "@/web/components/custom/input-dialog";
import PageViewport from "@/web/components/custom/page-viewport";
import { PublicPage } from "@/web/components/custom/public-page";
import { RouteSkeleton } from "@/web/components/custom/route-skeleton";
import TimeZoneProvider from "@/web/components/custom/time-zone-provider";
import { Toaster } from "@/web/components/ui/sonner";
import { TooltipProvider } from "@/web/components/ui/tooltip";
import type { DashboardClients } from "@/web/lib/api/dashboard-clients";
import { AppProviders, useSignedIn } from "@/web/lib/app-providers";
import { useSignedInGuess } from "@/web/lib/hooks/use-signed-in-guess";
import { documentCookies, readSidebarPrefs, readTimeZonePrefs } from "@/web/lib/utils/browser-prefs.utils";
import { AppFrame } from "./shell/app-frame";
import { BreadcrumbsGenerator } from "./shell/breadcrumbs-generator";
import { Sidebar } from "./shell/sidebar";

function Page() {
    return (
        <PageViewport>
            <Suspense fallback={<RouteSkeleton />}>
                <Outlet />
            </Suspense>
        </PageViewport>
    );
}

/**
 * Pages reached before a session exists, as the server lists them (src/api/host/sign-in-redirect.ts). The server sends
 * anyone without a session cookie from any other page to sign-in, so another page almost always opens signed in.
 */
const PUBLIC_PAGES = /^\/(auth|accept-invitation|route-auth|docs)(?:\/|$)/;

/**
 * The frame for someone signed in; a visitor sees the page alone, such as sign-in or the docs. A standalone page (sign-in,
 * a CLI login, an invitation) is alone for everyone, and shows at once: its ground and footer stand while its code and
 * `/me` load, so its card arriving moves nothing.
 */
function Frame() {
    const signedIn = useSignedIn();
    const guess = useSignedInGuess(signedIn);
    const pathname = useLocation({ select: (location) => location.pathname });
    const standalone = useMatches({ select: (matches) => matches.some((match) => match.staticData?.standalone) });
    if (standalone)
        return (
            <Suspense fallback={<PublicPage />}>
                <Outlet />
            </Suspense>
        );
    const publicPage = PUBLIC_PAGES.exec(pathname)?.[1];
    // While /me answers, a dashboard page already stands in its frame, so nothing moves when it arrives.
    if (signedIn === undefined && !publicPage)
        return (
            <AppFrame prefs={readSidebarPrefs(documentCookies())} sidebar={null}>
                <header className="topbar" />
                <PageViewport>
                    <RouteSkeleton />
                </PageViewport>
            </AppFrame>
        );
    // The docs read the same signed in or not, so they paint at once, in the frame they will most likely end in.
    if (signedIn === undefined && publicPage === "docs" && guess)
        return (
            <AppFrame prefs={readSidebarPrefs(documentCookies())} sidebar={null}>
                <header className="topbar" />
                <Page />
            </AppFrame>
        );
    // Every other public page stands alone (`standalone`); what is left reads as a visitor until `/me` says otherwise.
    if (!signedIn)
        return (
            <main className="flex min-h-svh min-w-0 flex-col">
                <Page />
            </main>
        );
    return (
        <>
            <AppFrame prefs={readSidebarPrefs(documentCookies())} sidebar={<Sidebar />}>
                <BreadcrumbsGenerator />
                <Page />
            </AppFrame>
            <AppLiveStatusProvider />
            <DeploymentActivityWatcher />
        </>
    );
}

/** The dashboard's root: its providers, the frame, and the dialogs every page can open. */
export default function RootLayout() {
    // The router's query cache and client, the ones its loaders read through.
    const { clients } = useRouteContext({ strict: false }) as { clients?: DashboardClients };
    return (
        <AppProviders clients={clients}>
            <TimeZoneProvider prefs={readTimeZonePrefs(documentCookies())}>
                {/* Dialogs render outside the sidebar, so tooltips need a provider above both. */}
                <TooltipProvider>
                    <Frame />
                    <Toaster />
                    <ConfirmDialog />
                    <InputDialog />
                    <GenericDialog />
                </TooltipProvider>
            </TimeZoneProvider>
        </AppProviders>
    );
}
