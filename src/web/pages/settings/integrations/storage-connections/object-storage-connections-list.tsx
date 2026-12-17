import { useState } from "react";
import { appContracts } from "@/shared/contracts/app";
import type { ComputeStorageUsageView, StorageConnectionView } from "@/shared/contracts/app/integrations";
import { formatBytes } from "@/shared/format/number";
import { scopingOf } from "@/shared/utils/storage-scoping.utils";
import { CloudflareLogo } from "@/web/components/custom/cloudflare-logo";
import FastployLogo from "@/web/components/custom/fastploy-logo";
import { useShowAll } from "@/web/components/custom/list-limit";
import { ProductIcon } from "@/web/components/custom/product-icons";
import { Progress } from "@/web/components/ui/progress";
import { usageTone } from "@/web/lib/utils/usage-tone.utils";

/** What the Organization's backups take on Fastploy Backups, against its allowance. */
type StorageUsage = { usedBytes: number; allowanceBytes: number };

import { useDeleteCredential } from "../integration-actions";
import { EditDeleteMenu, IntegrationRow, IntegrationRows, RowMark } from "../integration-card";
import StorageConnectionViewEditOverlay from "./object-storage-connection-edit-overlay";

export function StorageConnectionsList({
    connections,
    backupsUsage,
    computeStorage = [],
}: {
    connections: StorageConnectionView[];
    backupsUsage?: StorageUsage;
    computeStorage?: ComputeStorageUsageView[];
}) {
    const paged = useShowAll(connections, { limit: 5, noun: "connections" });
    const keptIn = (connection: StorageConnectionView) =>
        computeStorage.filter(
            ({ storageConnectionId }) => storageConnectionId === (connection.managed ? null : connection.id),
        );
    return (
        <div>
            <IntegrationRows>
                {paged.items.map((connection) =>
                    connection.managed ? (
                        <FastployBackupsRow
                            key={connection.id}
                            name={connection.name}
                            usage={backupsUsage}
                            computes={keptIn(connection)}
                        />
                    ) : (
                        <OwnStorageRow key={connection.id} connection={connection} computes={keptIn(connection)} />
                    ),
                )}
                {paged.more}
            </IntegrationRows>
        </div>
    );
}

/** Fastploy's own storage: nothing to edit, and it holds database backups unless one names another bucket. */
function FastployBackupsRow({
    name,
    usage,
    computes,
}: {
    name: string;
    usage?: StorageUsage;
    computes: ComputeStorageUsageView[];
}) {
    return (
        <IntegrationRow
            leading={
                <RowMark>
                    <FastployLogo className="size-4" />
                </RowMark>
            }
            title={name}
            meta="Included. 10 GB per Server."
            status={usage && <BackupsUsage usage={usage} />}
        >
            <ComputeUsage computes={computes} counted />
        </IntegrationRow>
    );
}

/**
 * What each Compute keeps in the storage, from the daily listing. On Fastploy Backups only continuous backups count
 * toward the allowance; images do not.
 */
function ComputeUsage({ computes, counted = false }: { computes: ComputeStorageUsageView[]; counted?: boolean }) {
    if (computes.length === 0) return null;
    return (
        <ul className="mt-1 space-y-1 text-copy-13 text-muted-foreground">
            {computes.map(({ computeName, imagesBytes, walBytes }) => {
                const parts = [
                    imagesBytes > 0 && `${formatBytes(imagesBytes)} of images`,
                    walBytes > 0 && `${formatBytes(walBytes)} of continuous backups${counted ? " (counted)" : ""}`,
                ].filter(Boolean);
                return <li key={computeName}>{`${computeName}: ${parts.length ? parts.join(", ") : "empty"}`}</li>;
            })}
        </ul>
    );
}

/** How full Fastploy Backups is. When it is full, new backups wait until fewer are kept. */
function BackupsUsage({ usage }: { usage: StorageUsage }) {
    const percent = Math.min(100, Math.round((usage.usedBytes / usage.allowanceBytes) * 100));
    return (
        <div className="st-usage">
            <div className="small">
                <span>Used</span>
                <span>
                    <b>{formatBytes(usage.usedBytes)}</b> of {formatBytes(usage.allowanceBytes)}
                </span>
            </div>
            <Progress value={percent} tone={usageTone(percent)} aria-label="Fastploy Backups used" />
        </div>
    );
}

function OwnStorageRow({
    connection,
    computes,
}: {
    connection: StorageConnectionView;
    computes: ComputeStorageUsageView[];
}) {
    const [editing, setEditing] = useState(false);
    const host = endpointHost(connection.endpoint);
    const remove = useDeleteCredential(appContracts.deleteStorageConnection, connection, {
        description: "Remove its Backup schedules first.",
        deleted: ({ warning }) => (warning ? `Storage Connection deleted. ${warning}` : "Storage Connection deleted"),
    });
    return (
        <>
            <IntegrationRow
                leading={
                    <RowMark>
                        {host.endsWith(".r2.cloudflarestorage.com") ? (
                            <CloudflareLogo alt="" className="h-auto w-4" />
                        ) : (
                            <ProductIcon.storageConnection />
                        )}
                    </RowMark>
                }
                title={connection.name}
                meta={`${connection.bucketName} · ${host}`}
                menu={
                    <EditDeleteMenu
                        label={connection.name}
                        onEdit={() => setEditing(true)}
                        onDelete={() => void remove()}
                    />
                }
            >
                {scopingOf(connection) === "KEY" && (
                    <p className="mt-1 text-copy-13 text-muted-foreground">
                        Its key reaches the whole bucket, so only images and the Backups of Production Environments use
                        it. Name a role to give each a key for its own folder.
                    </p>
                )}
                <ComputeUsage computes={computes} />
            </IntegrationRow>
            <StorageConnectionViewEditOverlay target={connection} open={editing} onOpenChange={setEditing} />
        </>
    );
}

/** The endpoint's host. Endpoints may be saved without a scheme, which `URL` would read as one. */
function endpointHost(endpoint: string) {
    try {
        return new URL(endpoint.includes("://") ? endpoint : `https://${endpoint}`).host;
    } catch {
        return endpoint;
    }
}
