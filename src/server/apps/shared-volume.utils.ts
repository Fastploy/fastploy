import type { App, AppVolume } from "@prisma/client";
import { ServiceException } from "@/shared/model/service.exception.model";

export function assertSharedVolume(
    source: AppVolume & { app: Pick<App, "projectId" | "environmentId"> },
    target: Pick<App, "id" | "projectId" | "environmentId">,
) {
    if (
        source.sharedVolumeId ||
        !source.shareWithOtherApps ||
        !source.sharedAccess ||
        source.appId === target.id ||
        source.app.projectId !== target.projectId ||
        source.app.environmentId !== target.environmentId
    ) {
        throw new ServiceException("Volume is not available for sharing with this App.");
    }
}
