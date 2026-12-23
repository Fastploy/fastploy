import { useId, useTransition } from "react";
import { appContracts } from "@/shared/contracts/app";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import { appPath } from "@/shared/utils/dashboard-paths.utils";
import { CopyButton } from "@/web/components/custom/copy-button";
import { ErrorBlock } from "@/web/components/custom/error-block";
import { Button } from "@/web/components/ui/button";
import { Link } from "@/web/components/ui/link";
import { SkeletonRows } from "@/web/components/ui/skeleton";
import { Switch } from "@/web/components/ui/switch";
import { useApiMutation } from "@/web/lib/api/use-api";
import { mutationResult } from "@/web/lib/api/use-api-form";
import { useConfirmDialog } from "@/web/lib/states/zustand.states";
import { Toast } from "@/web/lib/utils/toast.utils";
import { useDatabaseCredentials } from "../connect/db-credentials";
import { FileMark, useFileGuardedSave } from "../managed-by-file";

const ENGINES: Record<string, string> = {
    POSTGRES: "PostgreSQL",
    MYSQL: "MySQL",
    MARIADB: "MariaDB",
    MONGODB: "MongoDB",
    REDIS: "Redis",
};

/**
 * Opens a database to clients outside Fastploy, such as a front end on Vercel, over TLS only, and gives the address
 * to paste there. It sits on Connect, under the tunnel it is the fallback for.
 */
export default function PublicAccess({ app, readonly }: { app: AppExtendedModel; readonly: boolean }) {
    const guarded = useFileGuardedSave(app.id);
    const id = useId();
    const setPublicAccess = useApiMutation(appContracts.setPublicAccess, { problems: "caller" });
    const openConfirmDialog = useConfirmDialog((state) => state.openConfirmDialog);
    const [pending, startTransition] = useTransition();
    const enabled = Boolean(app.publicDomain);
    const engine = ENGINES[app.appType] ?? "The database";
    const restarts = app.appType === "MYSQL" || app.appType === "MARIADB";

    const toggle = (next: boolean) =>
        startTransition(async () => {
            if (restarts) {
                const confirmed = await openConfirmDialog({
                    title: next ? `Open ${app.name} to the internet?` : `Close ${app.name} to the internet?`,
                    description: `${engine} restarts once to serve its certificate, dropping open connections for a few seconds.`,
                    okButton: next ? "Turn on and restart" : "Turn off and restart",
                });
                if (!confirmed) return;
            }
            await guarded(["publicAccess"], () =>
                Toast.fromAction(
                    () =>
                        mutationResult(() =>
                            setPublicAccess.mutateAsync({ params: { appId: app.id }, body: { enabled: next } }),
                        ),
                    next ? "Public access turned on" : "Public access turned off",
                ),
            );
        });

    return (
        <section className="sp-section" aria-label="Public access">
            <div className="flex items-center justify-between gap-4">
                <div className="stack-2">
                    <label htmlFor={id}>Public access</label>
                    <span>
                        {enabled
                            ? "On, over TLS, for clients outside Fastploy"
                            : "Off. Turn on only for tools that can’t use the tunnel"}
                    </span>
                </div>
                <span className="flex items-center gap-2">
                    <FileMark fields={["publicAccess"]} />
                    <Switch
                        id={id}
                        aria-label="Public access"
                        checked={enabled}
                        disabled={readonly || pending}
                        onCheckedChange={toggle}
                    />
                </span>
            </div>
            {enabled && !readonly && (
                // A new address gives a new host, so it is read again.
                <PublicAddress key={app.publicDomain} appId={app.id} />
            )}
        </section>
    );
}

/** The host and port to paste into another platform; Connect lists the URLs, which carry the password. */
function PublicAddress({ appId }: { appId: string }) {
    const { credentials: value, problem, refetch } = useDatabaseCredentials(appId);
    if (problem) return <ErrorBlock presentation={problem} onRetry={refetch} />;
    if (!value) return <SkeletonRows label="Loading the public address" />;
    const connection = value.public;
    if (!connection) return <SkeletonRows label="Opening the database" />;
    const address = `${connection.hostname}:${connection.port}`;
    return (
        <div className="copy-field mt-3">
            <span className="font-mono" title={address}>
                {address}
            </span>
            <CopyButton value={address} label="Public address" />
        </div>
    );
}

/** Settings' Networking says whether the database is open and points to Connect, where it is turned on and off. */
export function PublicAccessPointer({ app }: { app: AppExtendedModel }) {
    const connect = appPath({
        projectId: app.projectId,
        environmentId: app.environmentId,
        appId: app.id,
        tab: "connect",
    });
    return (
        <div className="flex items-center justify-between gap-4">
            <div className="stack-2">
                <span>Public access</span>
                <span>{app.publicDomain ? "On, over TLS" : "Off"} · set on Connect</span>
            </div>
            <Button asChild size="sm" variant="outline">
                <Link href={connect}>Connect</Link>
            </Button>
        </div>
    );
}
