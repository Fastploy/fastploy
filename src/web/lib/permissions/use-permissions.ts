import type { OutputOf } from "@/shared/api/client";
import { appContracts } from "@/shared/contracts/app";
import { useApiQuery } from "@/web/lib/api/use-api";

export type Me = OutputOf<typeof appContracts.getMe>;

/**
 * What the signed-in person may do, from `/me`: the same rules the server authorizes with, so the dashboard hides only
 * what would be refused. The server stays the authority.
 */
export function permissionsOf(me: Me) {
    const project = (projectId: string) => me.projects[projectId];
    const projectOf = (projectId?: string) => (projectId ? project(projectId) : undefined);
    return {
        can: me.can,
        operator: me.can.operator,
        canReadProject: (projectId: string) => project(projectId)?.read === true,
        /** Read an App: its own permission, or its Project's. */
        canReadApp: (appId: string, projectId?: string) => appId in me.apps || projectOf(projectId)?.read === true,
        /** Change an App: its own `write`, or its Project's. */
        canWriteApp: (appId: string, projectId?: string) =>
            me.apps[appId] === "write" || projectOf(projectId)?.writeApps === true,
        canCreateApp: (projectId: string) => project(projectId)?.createApps === true,
        canDeleteApp: (projectId: string) => project(projectId)?.deleteApps === true,
    };
}

export type Permissions = ReturnType<typeof permissionsOf>;

/** The signed-in person and what they may do; `undefined` until `/me` has loaded. */
export function usePermissions(): { me: Me | undefined; permissions: Permissions | undefined } {
    const { data: me } = useApiQuery(appContracts.getMe);
    return { me, permissions: me ? permissionsOf(me) : undefined };
}
