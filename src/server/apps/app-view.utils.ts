import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import type { UserSession } from "@/shared/model/sim-session.model";
import { UserGroupUtils } from "@/shared/utils/role.utils";

/**
 * Readers get health check header names without values, which often carry tokens, and a registry username only as "",
 * so the page can still say credentials are configured.
 */
export function appForViewer(session: UserSession, app: AppExtendedModel): AppExtendedModel {
    if (UserGroupUtils.sessionHasWriteAccessForApp(session, app.id)) return app;
    return {
        ...app,
        healthCheckHttpHeadersJson: headerNamesOnly(app.healthCheckHttpHeadersJson),
        gitUsername: app.gitUsername ? "" : app.gitUsername,
        containerRegistryUsername: app.containerRegistryUsername ? "" : app.containerRegistryUsername,
    };
}

function headerNamesOnly(json: string | null | undefined) {
    if (!json) return json;
    try {
        const headers = JSON.parse(json) as { name: string }[];
        return JSON.stringify(headers.map(({ name }) => ({ name, value: "" })));
    } catch {
        return null;
    }
}
