import { IconEye, IconEyeOff } from "@tabler/icons-react";
import { type ReactNode, useState } from "react";
import type { OutputOf } from "@/shared/api/client";
import { appContracts } from "@/shared/contracts/app";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import { referenceName, referenceVariable } from "@/shared/utils/reference-variable.utils";
import { CopyButton } from "@/web/components/custom/copy-button";
import RetryNotice from "@/web/components/custom/retry-notice";
import { Button } from "@/web/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/web/components/ui/card";
import { HelpHint } from "@/web/components/ui/help-hint";
import { ListRow } from "@/web/components/ui/list-row";
import { SkeletonRows } from "@/web/components/ui/skeleton";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiQuery } from "@/web/lib/api/use-api";
import { tunnelCommand } from "./db-credentials.utils";

/** How to reach the database: the reference other Apps use, its credentials and its URLs, one row each. */
export default function DbCredentials({ app }: { app: AppExtendedModel }) {
    const { credentials, error, refresh } = useDatabaseCredentials(app.id);
    const reference = referenceVariable(referenceName(app), app.appType === "REDIS" ? "URL" : "DATABASE_URL");

    return (
        <Card>
            <CardHeader>
                <CardTitle>Connection</CardTitle>
                <CardDescription className="flex flex-wrap items-center gap-1">
                    Other Apps: use <code className="font-mono text-foreground">{reference}</code>
                    <CopyButton value={reference} label="Reference" />
                </CardDescription>
            </CardHeader>
            <CardContent>
                {error ? (
                    <RetryNotice message={error} onRetry={refresh} />
                ) : !credentials ? (
                    <SkeletonRows label="Loading connection details" />
                ) : (
                    <ConnectionRows credentials={credentials} tunnel={tunnelCommand(app.name)} />
                )}
            </CardContent>
        </Card>
    );
}

type Credentials = OutputOf<typeof appContracts.getDatabaseCredentials>;

/**
 * The database's credentials, which carry its password: read once per view, never kept in the cache after it, and
 * not read again when the window takes focus.
 */
export function useDatabaseCredentials(appId: string) {
    const { data, error, refetch } = useApiQuery(
        appContracts.getDatabaseCredentials,
        { params: { appId } },
        { gcTime: 0, refetchOnWindowFocus: false },
    );
    return {
        credentials: data,
        error: error ? presentFailure(error).summary : undefined,
        refresh: async () => {
            await refetch();
        },
    };
}

function ConnectionRows({ credentials, tunnel }: { credentials: Credentials; tunnel: string }) {
    return (
        <div className="divide-y">
            {credentials.databaseName && <ConnectionRow label="Database name" value={credentials.databaseName} />}
            {credentials.username && <ConnectionRow label="Username" value={credentials.username} />}
            {credentials.password && <ConnectionRow label="Password" value={credentials.password} secret />}
            <ConnectionRow label="Private domain" value={credentials.hostname} />
            <ConnectionRow label="Private port" value={`${credentials.port}`} />
            <ConnectionRow
                label="Private URL"
                value={credentials.internalConnectionUrl}
                secret
                hint={credentials.pooled && "Direct connection, for long-running backends and migrations."}
            />
            {credentials.pooled && <PooledRows pooled={credentials.pooled} />}
            {credentials.public && (
                <ConnectionRow
                    label="Public URL"
                    value={credentials.public.urls.direct}
                    secret
                    hint="From outside Fastploy, over TLS."
                />
            )}
            <ConnectionRow
                label="Database tunnel"
                value={tunnel}
                hint="Run it with the fastploy CLI in a folder linked to this Project. It opens a local port to the database."
            />
        </div>
    );
}

function PooledRows({ pooled }: { pooled: { transaction: string; session: string } }) {
    return (
        <>
            <ConnectionRow
                label="Transaction pooler"
                value={pooled.transaction}
                secret
                hint={
                    <>
                        For serverless functions and many short connections. Prisma needs <code>?pgbouncer=true</code>{" "}
                        and the Private URL as <code>directUrl</code>; postgres.js and Drizzle need{" "}
                        <code>prepare: false</code>.
                    </>
                }
            />
            <ConnectionRow
                label="Session pooler"
                value={pooled.session}
                secret
                hint="For many clients that need advisory locks, LISTEN/NOTIFY, or session-level SET."
            />
        </>
    );
}

/** A label, its value in mono (masked until revealed for a secret) and a copy button, on one hairline row. */
function ConnectionRow({
    label,
    value,
    secret = false,
    hint,
}: {
    label: string;
    value: string;
    secret?: boolean;
    hint?: ReactNode;
}) {
    const [revealed, setRevealed] = useState(false);
    return (
        <ListRow className="px-0">
            <span className="flex w-40 shrink-0 items-center gap-2 text-copy-13 text-muted-foreground">
                {label}
                {hint && <HelpHint label={`About ${label}`}>{hint}</HelpHint>}
            </span>
            <span
                className="min-w-0 flex-1 truncate font-mono text-copy-13"
                title={secret && !revealed ? undefined : value}
            >
                {secret && !revealed ? "••••••••••••" : value}
            </span>
            {secret && (
                <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="size-7 shrink-0 text-muted-foreground hover:text-foreground"
                    aria-label={`${revealed ? "Hide" : "Reveal"} ${label}`}
                    onClick={() => setRevealed((shown) => !shown)}
                >
                    {revealed ? <IconEyeOff /> : <IconEye />}
                </Button>
            )}
            <CopyButton value={value} label={label} />
        </ListRow>
    );
}
