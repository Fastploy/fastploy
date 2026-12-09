import { bind } from "@/api/bind";
import appService from "@/server/apps/app.service";
import appVariablesService from "@/server/apps/app-variables.service";
import zeeliVaultLinkService from "@/server/connections/zeeli-vault-link.service";
import environmentPreviewService from "@/server/stacks/file/environment-preview.service";
import { appVariableContracts } from "@/shared/contracts/v1/app-variables";

export const appVariableRoutes = [
    bind(appVariableContracts.listAppVariables, async ({ query, identity, resolved }) => {
        const { app } = resolved;
        const [{ names }, stored, link] = await Promise.all([
            appVariablesService.getViews(app.id, false).then((views) => views[query.preview ? "preview" : "app"]),
            appService.getById(app.id),
            zeeliVaultLinkService.getView(identity.session.organizationId, app.environmentId),
        ]);
        const { buildVariableNames } = stored;
        if (!link) return { names, buildVariableNames, vaultSelection: null, vaultKeys: [] };
        return { names, buildVariableNames, vaultSelection: stored.vaultSelection, vaultKeys: stored.vaultKeys };
    }),
    bind(appVariableContracts.setAppVariables, async ({ query, body, resolved }) => {
        const { app } = resolved;
        const names = await appVariablesService.setValues(app.id, body.variables, query.preview ? "preview" : "app");
        const marked = new Set(app.buildVariableNames);
        const removed = Object.keys(body.variables).filter((name) => body.variables[name] === null && marked.has(name));
        if (!query.preview && removed.length)
            await appVariablesService.markBuildVariables(
                app.id,
                Object.fromEntries(removed.map((name) => [name, false])),
            );
        if (query.preview) void environmentPreviewService.retryWaiting(app.id);
        return { names };
    }),
    bind(appVariableContracts.markBuildVariables, async ({ body, resolved }) => {
        const { app } = resolved;
        return { buildVariableNames: await appVariablesService.markBuildVariables(app.id, body.build) };
    }),
];
