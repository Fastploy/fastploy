import dataAccess from "../adapters/db.client";
import { CryptoUtils } from "../utils/crypto.utils";
import { SNAPSHOT_COMMAND_KEYS, snapshotCommands } from "./snapshot-command.utils";

const BATCH_SIZE = 200;

const RENAMED_KEYS: [string, string][] = [
    ["routes", "domains"],
    ["appPortExposures", "publicPorts"],
    ["publicHostname", "publicDomain"],
];

/** AppPortExposure.externalPort became publicPort, the same number. */
function withPublicPort(port: unknown): unknown {
    if (!port || typeof port !== "object" || !("externalPort" in port) || "publicPort" in port) return port;
    const { externalPort, ...rest } = port;
    return { ...rest, publicPort: externalPort };
}

/** The snapshot's JSON under the current names. */
export function withCurrentNames(json: string): string {
    const value: unknown = JSON.parse(json);
    if (!value || typeof value !== "object") return json;
    const snapshot: Record<string, unknown> = { ...value };
    for (const [before, after] of RENAMED_KEYS)
        if (before in snapshot && !(after in snapshot)) {
            snapshot[after] = snapshot[before];
            delete snapshot[before];
        }
    if (Array.isArray(snapshot.publicPorts)) snapshot.publicPorts = snapshot.publicPorts.map(withPublicPort);
    if (SNAPSHOT_COMMAND_KEYS.some((key) => key in snapshot)) {
        Object.assign(snapshot, snapshotCommands(snapshot));
        for (const key of SNAPSHOT_COMMAND_KEYS) delete snapshot[key];
    }
    return JSON.stringify(snapshot);
}

/**
 * Snapshots are encrypted, so SQL cannot rename their keys: the migrate step does, before anything reads them. One that
 * cannot be read stays as it is and never stops the step; running it was refused already. Returns how many it renamed.
 */
export async function renameFormerSnapshotNames() {
    let renamed = 0;
    let after = "";
    for (;;) {
        const rows = await dataAccess.client.appDeployment.findMany({
            where: { id: { gt: after }, encryptedApp: { not: null } },
            select: { id: true, encryptedApp: true },
            orderBy: { id: "asc" },
            take: BATCH_SIZE,
        });
        if (rows.length === 0) break;
        after = rows[rows.length - 1].id;
        for (const { id, encryptedApp } of rows) {
            const current = encryptedApp && currentSnapshot(id, encryptedApp);
            if (!current) continue;
            // Raw, so its updatedAt still says when the Deployment itself last changed.
            renamed += await dataAccess.client.$executeRaw`
                UPDATE "AppDeployment" SET "encryptedApp" = ${current}
                WHERE id = ${id} AND "encryptedApp" = ${encryptedApp}`;
        }
    }
    if (renamed > 0) console.log(`Renamed the settings of ${renamed} Deployments to their current names.`);
    return renamed;
}

/** Undefined when it already has the current names, or cannot be read. */
function currentSnapshot(id: string, encryptedApp: string): string | undefined {
    try {
        const json = CryptoUtils.decrypt(encryptedApp);
        const current = withCurrentNames(json);
        return current === json ? undefined : CryptoUtils.encrypt(current);
    } catch (error) {
        // Only named: the message could quote a value.
        console.warn(
            `The settings of Deployment ${id} cannot be read (${error instanceof Error ? error.name : "unknown error"}).`,
        );
        return undefined;
    }
}
