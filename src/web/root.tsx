import { Outlet } from "@tanstack/react-router";
import { Suspense } from "react";
import AppLiveStatusProvider from "@/web/components/custom/app-live-status-provider";
import { ConfirmDialog } from "@/web/components/custom/confirm-dialog";
import DeploymentActivityWatcher from "@/web/components/custom/deployment-activity-panel";
import { GenericDialog } from "@/web/components/custom/generic-dialog";
import { InputDialog } from "@/web/components/custom/input-dialog";
import { PageSkeleton } from "@/web/components/custom/page-header";
import PageViewport from "@/web/components/custom/page-viewport";
import TimeZoneProvider from "@/web/components/custom/time-zone-provider";
import { Toaster } from "@/web/components/ui/sonner";
import { TooltipProvider } from "@/web/components/ui/tooltip";
import { AppProviders, useSignedIn } from "@/web/lib/app-providers";
import { documentCookies, readSidebarPrefs, readTimeZonePrefs } from "@/web/lib/utils/browser-prefs.utils";
import { AppFrame } from "./shell/app-frame";
import { BreadcrumbsGenerator } from "./shell/breadcrumbs-generator";
import { Sidebar } from "./shell/sidebar";

function Page() {
    return (
        <PageViewport>
            <Suspense fallback={<PageSkeleton />}>
                <Outlet />
            </Suspense>
        </PageViewport>
    );
}

/** The frame for someone signed in; a visitor sees the page alone, such as sign-in or the docs. */
function Frame() {
    const signedIn = useSignedIn();
    if (signedIn === undefined) return <PageSkeleton />;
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
    return (
        <AppProviders>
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
