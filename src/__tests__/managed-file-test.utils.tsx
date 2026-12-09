import { type RenderOptions, render } from "@testing-library/react";
import type { ReactElement } from "react";
import type { StackAppMembershipModel } from "@/shared/model/stack.model";
import { GenericDialog } from "@/web/components/custom/generic-dialog";
import { TooltipProvider } from "@/web/components/ui/tooltip";
import { ManagedFileProvider } from "@/web/pages/project/app/$appId/managed-by-file";

/** The fastploy.yaml Stack test Apps belong to; `overriddenFields` were saved here since the file applied. */
function testFileStack(managedFields: string[], overriddenFields: string[] = []): StackAppMembershipModel {
    return {
        stackId: "stack-1",
        stackName: "Shop",
        projectId: "demo-project",
        environmentId: "demo-environment",
        serviceName: "api",
        managedFields,
        overriddenFields,
        fileUrl: "https://github.com/acme/shop/blob/main/fastploy.yaml",
    };
}

/** Renders part of an App page for an App whose fastploy.yaml sets these fields, with the page's dialog host. */
export function renderManaged(
    ui: ReactElement,
    managedFields: string[],
    options?: RenderOptions & { overriddenFields?: string[] },
) {
    return render(
        <TooltipProvider>
            <ManagedFileProvider membership={testFileStack(managedFields, options?.overriddenFields)}>
                {ui}
                <GenericDialog />
            </ManagedFileProvider>
        </TooltipProvider>,
        options,
    );
}
