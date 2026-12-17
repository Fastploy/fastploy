import { IconCopyFilled } from "@tabler/icons-react";
import { toast } from "sonner";
import { appPath } from "@/shared/utils/dashboard-paths.utils";
import { ProductIcon } from "@/web/components/custom/product-icons";
import { type ListedCommand, type PaletteContext, type PaletteMatches, registerCommands } from "../registry";
import { deployBlocker } from "./deploy.utils";

type App = PaletteMatches["apps"][number];

/** Whether the page is the App's, in its canvas panel or on its full page, at any tab. */
function isOnScreen({ projectId, environmentId, id }: App, pathname: string) {
    const path = appPath({ projectId, environmentId, appId: id });
    return pathname === path || pathname.startsWith(`${path}/`);
}

/** Actions about the App on screen, first in the palette while its page is open. */
function appOnScreen(app: App, isDeploying: PaletteContext["isDeploying"]): ListedCommand[] {
    const group = app.name;
    const at = (tab: string) =>
        appPath({ projectId: app.projectId, environmentId: app.environmentId, appId: app.id, tab });
    return [
        {
            kind: "action",
            id: "this-app:deploy",
            label: "Deploy",
            group,
            pinned: true,
            icon: ProductIcon.deployment,
            keywords: [app.name],
            unavailable: deployBlocker(app, isDeploying),
            run: ({ deployApp }) => deployApp(app),
            allowed: ({ canWriteApp }) => canWriteApp(app.id, app.projectId),
        },
        {
            kind: "action",
            id: "this-app:logs",
            label: "Open logs",
            group,
            pinned: true,
            icon: ProductIcon.logs,
            keywords: [app.name],
            href: at("overview"),
        },
        {
            kind: "action",
            id: "this-app:variables",
            label: "Variables",
            group,
            pinned: true,
            icon: ProductIcon.variables,
            keywords: [app.name],
            href: at("variables"),
        },
        {
            kind: "action",
            id: "this-app:copy-id",
            label: "Copy App ID",
            group,
            pinned: true,
            icon: IconCopyFilled,
            keywords: [app.name],
            run: async () => {
                await navigator.clipboard.writeText(app.id);
                toast.success("App ID copied");
            },
        },
    ];
}

registerCommands("app-on-screen", {
    listed: ({ matches, pathname, isDeploying }) => {
        const app = matches.apps.find((candidate) => isOnScreen(candidate, pathname));
        return app ? appOnScreen(app, isDeploying) : [];
    },
});
