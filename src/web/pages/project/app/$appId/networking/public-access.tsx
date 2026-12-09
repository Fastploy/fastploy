import { useId, useTransition } from "react";
import { appContracts } from "@/shared/contracts/app";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import CopyInputField from "@/web/components/custom/copy-input-field";
import RetryNotice from "@/web/components/custom/retry-notice";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/web/components/ui/card";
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
 * Opens a database to clients outside Fastploy, such as a front end on Vercel, over TLS only, and gives
 * the connection strings to paste there.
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
        <Card>
            <CardHeader
                actions={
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
                }
            >
                <CardTitle>
                    <label htmlFor={id}>Public access</label>
                </CardTitle>
                <CardDescription>
                    {enabled
                        ? "Clients outside Fastploy connect over TLS with the password."
                        : "Lets clients outside Fastploy, such as Vercel, connect over TLS."}
                </CardDescription>
            </CardHeader>
            {enabled && !readonly && (
                <CardContent>
                    {/* A new address or pooler gives new strings, so they are read again. */}
                    <PublicUrls key={`${app.publicDomain}:${app.connectionPooling}`} appId={app.id} />
                </CardContent>
            )}
        </Card>
    );
}

/** The connection strings to paste into another platform, which carry the password. */
function PublicUrls({ appId }: { appId: string }) {
    const { credentials: value, error, refresh } = useDatabaseCredentials(appId);
    if (error) return <RetryNotice message={error} onRetry={refresh} />;
    if (!value) return <SkeletonRows label="Loading connection strings" />;
    const connection = value.public;
    if (!connection) return <SkeletonRows label="Opening the database" />;
    return (
        <div className="grid gap-4 md:grid-cols-2">
            <CopyInputField label="Host" value={connection.hostname} />
            <CopyInputField label="Port" value={String(connection.port)} />
            <div className="space-y-2 md:col-span-2">
                <CopyInputField label="Connection URL" secret value={connection.urls.direct} />
                {connection.urls.pooled && (
                    <p className="text-copy-13 text-muted-foreground">For long-running backends and migrations.</p>
                )}
            </div>
            {connection.urls.pooled && (
                <div className="space-y-2 md:col-span-2">
                    <CopyInputField label="Pooled URL" secret value={connection.urls.pooled} />
                    <p className="text-copy-13 text-muted-foreground">
                        For serverless functions. Prisma needs <code>?pgbouncer=true</code>.
                    </p>
                </div>
            )}
        </div>
    );
}
