import { IconWorldFilled } from "@tabler/icons-react";
import { environmentLabel } from "@/shared/format/environment";
import { appPath, deploymentPath, type EnvironmentRef } from "@/shared/utils/dashboard-paths.utils";
import { ProductIcon } from "@/web/components/custom/product-icons";
import { type ListedCommand, type PaletteContext, type PaletteMatches, registerCommands } from "../registry";
import { deployBlocker } from "./deploy.utils";

type App = PaletteMatches["apps"][number];

const SHORT_SHA = 7;

const appHref = ({ projectId, environmentId }: EnvironmentRef, appId: string, tab?: string, section?: string) =>
    appPath({ projectId, environmentId, appId, tab, section });

/** Where an App lives: its Project and Environment. */
const placeOf = (app: App) => `${app.projectName} · ${environmentLabel(app.environmentName)}`;

/**
 * Every App the person may deploy, offered once they type so the resting list stays short; one that cannot deploy now
 * is listed disabled with the reason.
 */
function deployCommands(apps: App[], isDeploying: PaletteContext["isDeploying"]): ListedCommand[] {
    return apps.map((app) => ({
        kind: "action",
        id: `deploy:${app.id}`,
        label: `Deploy ${app.name}`,
        group: "Actions",
        icon: ProductIcon.deployment,
        detail: placeOf(app),
        unavailable: deployBlocker(app, isDeploying),
        run: ({ deployApp }) => deployApp(app),
        allowed: ({ canWriteApp }) => canWriteApp(app.id, app.projectId),
    }));
}

/** The Apps, and the domains and commits of the Apps, the search route found; a commit opens its newest Deployment. */
function appObjects({ apps, appDomains, commits }: PaletteMatches): ListedCommand[] {
    const projectOf = new Map(apps.map((app) => [app.id, app.projectId]));
    const readable = (appId: string) => (permissions: PaletteContext["permissions"]) =>
        permissions.canReadApp(appId, projectOf.get(appId));
    return [
        ...apps.map(
            (app): ListedCommand => ({
                kind: "object",
                id: `app:${app.id}`,
                label: app.name,
                group: "Jump to",
                icon: ProductIcon.app,
                detail: placeOf(app),
                href: appHref(app, app.id),
                allowed: readable(app.id),
            }),
        ),
        ...appDomains.map(
            ({ hostname, appId, appName, ...environment }): ListedCommand => ({
                kind: "object",
                // One domain can reach several Apps by its paths, so the App is part of the ID.
                id: `domain:${hostname}:${appId}`,
                label: hostname,
                group: "App domains",
                icon: IconWorldFilled,
                detail: appName,
                href: appHref(environment, appId, "settings", "networking"),
                allowed: readable(appId),
            }),
        ),
        ...commits.map(
            ({ sha, message, appId, appName, deploymentId }): ListedCommand => ({
                kind: "object",
                id: `commit:${appId}:${sha}`,
                label: message?.split("\n")[0] || `Commit ${sha.slice(0, SHORT_SHA)}`,
                group: "Commits",
                icon: ProductIcon.commit,
                detail: `${sha.slice(0, SHORT_SHA)} · ${appName}`,
                keywords: [sha],
                href: deploymentPath(deploymentId),
                allowed: readable(appId),
            }),
        ),
    ];
}

registerCommands("apps", {
    listed: ({ matches, search, isDeploying }) => [
        ...(search.trim() ? deployCommands(matches.apps, isDeploying) : []),
        ...appObjects(matches),
    ],
});
