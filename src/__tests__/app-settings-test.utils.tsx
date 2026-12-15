import type { RenderOptions } from "@testing-library/react";
import type { ReactNode } from "react";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import { SettingsFilterProvider } from "@/web/components/custom/settings-filter";
import { TooltipProvider } from "@/web/components/ui/tooltip";
import type { createTestApi } from "./api-test-client";

type Result = { status?: string; message?: string; errors?: Record<string, string[]>; data?: unknown } | undefined;

/**
 * A fake route for one of an App's settings: `handler` takes the body and the App, and answers as a save did,
 * `{ status: "success", data }` or `{ status: "error", message, errors }`, which becomes the problem the API sends.
 */
export function settingRoute(handler: (body: unknown, appId: string) => unknown) {
    return async ({ body, params }: { body: unknown; params: Record<string, string> }) => {
        const result = (await handler(body, params.appId ?? "")) as Result;
        if (result?.status !== "error") return result?.data;
        return new ApiProblem(result.errors ? 422 : 400, {
            detail: result.message,
            ...(result.errors ? { errors: result.errors } : {}),
        });
    };
}

/** The fake API's providers with the tooltips settings cards show, as a render's `wrapper`. */
export function settingsWrapper(api: ReturnType<typeof createTestApi>): RenderOptions["wrapper"] {
    return ({ children }: { children: ReactNode }) => (
        <api.wrapper>
            <TooltipProvider>{children}</TooltipProvider>
        </api.wrapper>
    );
}

/** As on an App's Settings tab, where rare settings wait behind "Show all settings" until they hold a value. */
export function FoldedSettings({ children }: { children: ReactNode }) {
    return (
        <SettingsFilterProvider
            value={{ query: "", showAll: false, hidden: new Set(), reportHidden: () => () => undefined }}
        >
            {children}
        </SettingsFilterProvider>
    );
}

type FileRoutes = {
    /** Called with the App and the fields, answering `{ status, data }` or `{ status, message }`. */
    overrideFileFields: (appId: string, fields: string[]) => unknown;
    /** Called with the App and what to write or remove, answering `{ status, data: proposal }`. */
    proposeFileChanges?: (appId: string, input: { fields: string[]; mode: string }) => unknown;
};

/** Answers the routes fastploy.yaml's save choice calls: the override, then the pull request. */
export function answerFileRoutes(api: ReturnType<typeof createTestApi>, routes: FileRoutes) {
    api.answer(
        appContracts.overrideFileFields,
        settingRoute((body, appId) => routes.overrideFileFields(appId, (body as { fields: string[] }).fields)),
    );
    api.answer(
        appContracts.proposeFileChanges,
        settingRoute((body, appId) => routes.proposeFileChanges?.(appId, body as { fields: string[]; mode: string })),
    );
}
