import { useState } from "react";
import { appContracts } from "@/shared/contracts/app";
import { PLATFORM_TARGET } from "@/shared/model/operator-change.model";
import type { PlatformTask } from "@/shared/model/platform-task.model";
import { PageSection } from "@/web/components/custom/page-header";
import { Button } from "@/web/components/ui/button";
import { ListRow, ListRowGroup } from "@/web/components/ui/list-row";
import { useApiMutation } from "@/web/lib/api/use-api";
import { useInputDialog } from "@/web/lib/states/zustand.states";
import { Actions } from "@/web/lib/utils/actions.utils";
import { Toast } from "@/web/lib/utils/toast.utils";
import { useAuditReason } from "../../use-audit-reason";

type Organization = { id: string; name: string };
type Operation = {
    label: string;
    description: string;
    destructive?: boolean;
    /** The task it runs, which its confirmation is issued for. */
    action: PlatformTask;
    scope: "platform" | "organization";
};
const platformOperations: Operation[] = [
    {
        scope: "platform",
        label: "Clean temporary files",
        description: "Deletes the control plane's temporary files. Uploads, downloads and exports in progress stop.",
        action: "cleanupOldTmpFiles",
    },
    {
        scope: "platform",
        label: "Delete old App logs",
        description: "Deletes App logs older than 20 days in every Organization.",
        action: "deleteOldAppLogs",
    },
];
const serverOperations: Operation[] = [
    {
        scope: "organization",
        label: "Restart image storage",
        description: "Builds and deployments may pause while it restarts.",
        action: "updateRegistry",
    },
    {
        scope: "organization",
        label: "Delete all stored images",
        description: "Includes images running Apps use: they can't restart or roll back until they're built again.",
        destructive: true,
        action: "purgeRegistryImages",
    },
];

export default function FastployMaintenanceSettings({
    organization,
    organizationPicker,
}: {
    /** The Organization the Organization section's tasks run on. */
    organization?: Organization;
    /** Above the Organization section's tasks: they only run once one is chosen. */
    organizationPicker?: React.ReactNode;
}) {
    return (
        <div className="flex flex-col gap-6">
            <MaintenanceOperations title="Control plane" operations={platformOperations} />
            <MaintenanceOperations
                title="Organization Compute"
                operations={serverOperations}
                organization={organization}
                picker={organizationPicker}
            />
        </div>
    );
}

/** A destructive task first asks for the name of the Organization it empties, as the dashboard does. */
function useTypedName() {
    const openInputDialog = useInputDialog((state) => state.openInputDialog);
    return async (operation: Operation, organization?: Organization) => {
        if (!operation.destructive || !organization) return true;
        const typed = await openInputDialog({
            title: `${operation.label}?`,
            description: operation.description,
            okButton: operation.label,
            destructive: true,
            fieldName: `Enter ${organization.name} to confirm`,
            placeholder: organization.name,
            confirmationValue: organization.name,
        });
        return typed === organization.name;
    };
}

function MaintenanceOperations({
    title,
    operations,
    organization,
    picker,
}: {
    title: string;
    operations: Operation[];
    organization?: Organization;
    picker?: React.ReactNode;
}) {
    const confirmName = useTypedName();
    const auditReason = useAuditReason();
    const runTask = useApiMutation(appContracts.runPlatformTask, { problems: "caller" });
    const [pending, setPending] = useState(false);
    const run = async (operation: Operation) => {
        if (pending) return;
        setPending(true);
        try {
            if (!(await confirmName(operation, organization))) return;
            const reason = await auditReason(
                {
                    title: `${operation.label}?`,
                    description: operation.description,
                    okButton: operation.label,
                    destructive: operation.destructive,
                },
                {
                    action: operation.action,
                    target: operation.scope === "platform" ? PLATFORM_TARGET : (organization?.id ?? ""),
                },
            );
            if (!reason) return;
            const organizationId = operation.scope === "organization" ? organization?.id : undefined;
            await Toast.fromMutation(
                () => runTask.mutateAsync({ params: { task: operation.action }, body: { organizationId, reason } }),
                ({ message }) => message,
                `${operation.label}…`,
            );
        } finally {
            setPending(false);
        }
    };
    return (
        <PageSection title={title}>
            {picker}
            <ListRowGroup>
                {operations.map((operation) => (
                    <ListRow key={operation.label} density="comfortable" className="justify-between gap-6">
                        <span className="min-w-0 space-y-1">
                            <span className="block text-label-14">{operation.label}</span>
                            <span className="block text-copy-13 text-muted-foreground">{operation.description}</span>
                        </span>
                        <Button
                            variant={operation.destructive ? "destructive" : "outline"}
                            size="sm"
                            className="shrink-0"
                            disabled={pending || (operation.scope === "organization" && !organization)}
                            onClick={Actions.handler(() => run(operation))}
                        >
                            Run
                        </Button>
                    </ListRow>
                ))}
            </ListRowGroup>
        </PageSection>
    );
}
