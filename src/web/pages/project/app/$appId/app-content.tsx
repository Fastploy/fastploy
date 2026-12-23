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
    if (!page.data || !settings.data) {
        const failed = [page, settings].filter(({ isLoadingError }) => isLoadingError);
        if (!failed[0]) return <PanelSkeleton />;
        return (
            <ErrorBlock
                presentation={presentFailure(failed[0].error)}
                onRetry={() => Promise.all(failed.map(({ refetch }) => refetch()))}
            />
        );
    }
    return <AppTabs {...page.data} {...settings.data} />;
}
