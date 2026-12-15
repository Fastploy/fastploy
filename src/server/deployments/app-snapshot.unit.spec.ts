import { createTestApp } from "@/__tests__/app-test.utils";

vi.mock("../utils/crypto.utils", () => ({
    CryptoUtils: { decrypt: (value: string) => value, encrypt: (value: string) => value },
}));

import { decodeAppDeploymentSnapshot, decodeComparableSnapshot } from "./app-deployment.service";

const at = new Date("2026-10-07T15:58:26.000Z");

/** As the snapshot was written then: dates tagged, no Environment.deployedAt, the port under its old name. */
function snapshotWrittenBefore(changes: Record<string, unknown> = {}) {
    const { deployedAt: _deployedAt, ...environment } = createTestApp().environment;
    const app = {
        ...createTestApp(),
        environment,
        publicPorts: [
            {
                id: "port-1",
                appId: "demo-app",
                computeId: "compute-1",
                port: 5432,
                externalPort: 30881,
                createdAt: at,
                updatedAt: at,
            },
        ],
        ...changes,
    };
    return JSON.stringify(app, function (key, value) {
        const original = this[key];
        return original instanceof Date ? { $date: original.toISOString() } : value;
    });
}

const volumeBeforeHandles = {
    id: "volume-1",
    appId: "demo-app",
    containerMountPath: "/data",
    size: 1024,
    sharedAccess: false,
    shareWithOtherApps: false,
    readOnly: false,
    storageType: "LOCAL",
    createdAt: at,
    updatedAt: at,
};

describe("Deployment snapshots written by earlier releases", () => {
    it("decode with the real models: no Environment.deployedAt yet, and the public port under its old name", () => {
        const snapshot = decodeAppDeploymentSnapshot(snapshotWrittenBefore());

        expect(snapshot.environment.deployedAt).toBeNull();
        expect(snapshot.publicPorts).toEqual([expect.objectContaining({ port: 5432, publicPort: 30881 })]);
        expect(snapshot.publicPorts[0]).not.toHaveProperty("externalPort");
    });

    it("compare as none when they predate Volume handles, which running one still refuses", () => {
        const encrypted = snapshotWrittenBefore({ appVolumes: [volumeBeforeHandles] });

        expect(() => decodeAppDeploymentSnapshot(encrypted)).toThrow();
        expect(decodeComparableSnapshot(encrypted)).toBeUndefined();
        expect(decodeComparableSnapshot(null)).toBeUndefined();
        expect(decodeComparableSnapshot(snapshotWrittenBefore())?.id).toBe(createTestApp().id);
    });
});
