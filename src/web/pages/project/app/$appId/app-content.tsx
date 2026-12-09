import { appContracts } from "@/shared/contracts/app";
import { ErrorBlock } from "@/web/components/custom/error-block";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiQuery } from "@/web/lib/api/use-api";
import { PanelSkeleton } from "../../$projectId/project-overview";
import AppTabs from "./app-tabs";

/** One App's tabs, read through the API: the App page and the canvas panel both show it. */
export default function AppContent({ appId }: { appId: string }) {
    const page = useApiQuery(appContracts.getApp, { params: { appId } });
    const settings = useApiQuery(appContracts.getAppSettings, { params: { appId } });
    const error = page.error ?? settings.error;
    if (error) return <ErrorBlock presentation={presentFailure(error)} />;
    if (!page.data || !settings.data) return <PanelSkeleton />;
    return <AppTabs {...page.data} {...settings.data} />;
}
