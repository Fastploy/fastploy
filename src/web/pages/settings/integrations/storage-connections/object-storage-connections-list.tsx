import { useState } from "react";
import { appContracts } from "@/shared/contracts/app";
import type { ComputeStorageUsageView, StorageConnectionView } from "@/shared/contracts/app/integrations";
import { formatBytes } from "@/shared/format/number";
import { scopingOf } from "@/shared/utils/storage-scoping.utils";
import FastployLogo from "@/web/components/custom/fastploy-logo";
import { useShowAll } from "@/web/components/custom/list-limit";
import { ProductIcon } from "@/web/components/custom/product-icons";
import { CloudflareLogo } from "@/web/components/custom/provider-logos";
import { Progress } from "@/web/components/ui/progress";
import { usageTone } from "@/web/lib/utils/usage-tone.utils";

/** What the Organization's backups take on Fastploy Backups, against its allowance. */
type StorageUsage = { usedBytes: number; allowanceBytes: number };

import { useDeleteCredential } from "../integration-actions";
import { EditDeleteMenu, IntegrationRow, RowMark } from "../integration-card";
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
        <>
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
        </>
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
            meta="Included · 10 GB per Server"
            status={usage && <BackupsUsage usage={usage} />}
        >
            {computes.length > 1 && <ComputeUsage computes={computes} />}
        </IntegrationRow>
    );
}

/** What a Compute keeps in the storage, from the daily listing: "9.24 GB of images", "59.8 KB of continuous backups". */
function keptParts({ imagesBytes, walBytes }: ComputeStorageUsageView) {
    const parts = [
        imagesBytes > 0 && `${formatBytes(imagesBytes)} of images`,
        walBytes > 0 && `${formatBytes(walBytes)} of continuous backups`,
    ].filter((part) => part !== false);
    return parts.length ? parts : ["Empty"];
}

/** What each of several Computes keeps in the storage; a single one's stands at the row's end instead. */
function ComputeUsage({ computes }: { computes: ComputeStorageUsageView[] }) {
    return (
        <ul className="mt-1 space-y-1 text-label-12 text-muted-foreground">
            {computes.map((compute) => (
                <li key={compute.computeName}>{`${compute.computeName}: ${keptParts(compute).join(", ")}`}</li>
            ))}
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
        description:
            "Remove the Backup schedules and Compute images that use it first. Fastploy then forgets its keys; other files in the bucket stay.",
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
                meta={
                    <span title={connection.endpoint}>
                        {storageProvider(host)} · {connection.bucketName}
                    </span>
                }
                status={
                    computes.length === 1 && (
                        <span className="st-kept">
                            {keptParts(computes[0]).map((part) => (
                                <span key={part}>{part}</span>
                            ))}
                        </span>
                    )
                }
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
                {computes.length > 1 && <ComputeUsage computes={computes} />}
            </IntegrationRow>
            <StorageConnectionViewEditOverlay target={connection} open={editing} onOpenChange={setEditing} />
        </>
    );
}

const STORAGE_PROVIDERS: [suffix: string, name: string][] = [
    [".r2.cloudflarestorage.com", "Cloudflare R2"],
    [".amazonaws.com", "AWS S3"],
    [".backblazeb2.com", "Backblaze B2"],
];

/** Who runs the storage, by name where the host says so, since an R2 host is mostly an account's ID; else its host. */
function storageProvider(host: string) {
    return STORAGE_PROVIDERS.find(([suffix]) => host.endsWith(suffix))?.[1] ?? host;
}

/** The endpoint's host. Endpoints may be saved without a scheme, which `URL` would read as one. */
function endpointHost(endpoint: string) {
    try {
        return new URL(endpoint.includes("://") ? endpoint : `https://${endpoint}`).host;
    } catch {
        return endpoint;
    }
}
