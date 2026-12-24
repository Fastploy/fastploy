import { createTestApp } from "@/__tests__/app-test.utils";
import { keepsRunningCommit, NEW_APP_CHANGE } from "@/shared/model/deployment-info.model";

vi.mock("../utils/crypto.utils", () => ({
    CryptoUtils: { decrypt: (value: string) => value, encrypt: (value: string) => value },
}));

import { decodeAppDeploymentSnapshot, decodeComparableSnapshot } from "./app-deployment.service";

const at = new Date("2026-10-07T15:58:26.000Z");
const volume = {
    id: "volume-1",
    appId: "demo-app",
    containerMountPath: "/data",
    size: 1024,
    sharedAccess: false,
    shareWithOtherApps: false,
    readOnly: false,
    createdAt: at,
    updatedAt: at,
};

/** Encoded as Deployments store it, dates tagged; the Environment has no deployedAt and the Volume no handle. */
function oldSnapshot(changes: Record<string, unknown> = {}) {
    const { deployedAt: _deployedAt, ...environment } = createTestApp().environment;
    const app = { ...createTestApp(), environment, appVolumes: [volume], ...changes };
    return JSON.stringify(app, function (key, value) {
        const original = this[key];
        return original instanceof Date ? { $date: original.toISOString() } : value;
    });
}

describe("Deployment snapshots with older shapes", () => {
    it("decode with the real models: no Environment.deployedAt and no Volume handle", () => {
        const snapshot = decodeAppDeploymentSnapshot(oldSnapshot());

        expect(snapshot.environment.deployedAt).toBeNull();
        expect(snapshot.appVolumes).toEqual([expect.objectContaining({ id: "volume-1", containerMountPath: "/data" })]);
    });
});

describe("decodeComparableSnapshot", () => {
    const unreadable = oldSnapshot({ appVolumes: [{ ...volume, containerMountPath: undefined }] });

    it("compares a snapshot the models cannot read, or a forgotten one, as none, while running it stays refused", () => {
        expect(() => decodeAppDeploymentSnapshot(unreadable)).toThrow(/appVolumes[\s\S]*containerMountPath/);
        expect(decodeComparableSnapshot(unreadable)).toBeUndefined();
        expect(decodeComparableSnapshot(null)).toBeUndefined();
        expect(decodeComparableSnapshot(oldSnapshot())?.id).toBe(createTestApp().id);
    });

    it("still fails on a snapshot that is not JSON", () => {
        expect(() => decodeComparableSnapshot("not json")).toThrow(SyntaxError);
    });

    it("builds the branch's newest commit when there is nothing to compare with", () => {
        expect(keepsRunningCommit([NEW_APP_CHANGE])).toBe(false);
        expect(keepsRunningCommit(["Variables"])).toBe(true);
    });
});
