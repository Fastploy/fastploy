import type { BoundRoute } from "@/api/bind";
import { createPipeline } from "@/api/pipeline";
import { buildLogsRoute } from "./build-logs.routes";
import { deploymentStatusRoute } from "./deployment-status.routes";
import { replicaLogsRoute } from "./replica-logs.routes";
import { volumeDataDownloadRoute } from "./volume-data-download.routes";

export const rawRoutes: BoundRoute[] = [
    buildLogsRoute,
    deploymentStatusRoute,
    replicaLogsRoute,
    volumeDataDownloadRoute,
];

export const handleRawRequest = createPipeline({ surface: "raw", routes: rawRoutes });
