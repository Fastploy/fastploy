import { dataVolumeOf, startFailureReason } from "./database-upgrade.utils";

describe("dataVolumeOf", () => {
    const volume = (id: string, containerMountPath: string, sharedVolumeId: string | null = null) => ({
        id,
        containerMountPath,
        sharedVolumeId,
    });

    it("picks the deepest Volume whose mount path holds PGDATA", () => {
        const volumes = [volume("root", "/var/lib"), volume("data", "/var/lib/fp-postgres"), volume("logs", "/logs")];
        expect(dataVolumeOf("/var/lib/fp-postgres/data", volumes).id).toBe("data");
        expect(dataVolumeOf("/var/lib/fp-postgres", volumes).id).toBe("data");
        expect(dataVolumeOf("/var/lib/other", volumes).id).toBe("root");
    });

    it("does not take a sibling directory with the same prefix", () => {
        expect(() => dataVolumeOf("/var/lib/fp-postgres-2/data", [volume("data", "/var/lib/fp-postgres")])).toThrow(
            "which is on none of its Volumes",
        );
    });

    it("refuses data on another App's Volume", () => {
        expect(() => dataVolumeOf("/data/pg", [volume("shared", "/data", "volume-of-another-app")])).toThrow(
            "on another App's Volume",
        );
    });
});

it("says why the other version did not start by the first line, or by how its Deployment ended", () => {
    const ended = (status: string, errorMessage: string | null = null) => startFailureReason({ status, errorMessage });
    expect(ended("ERROR", 'The container exited with code 14.\n{"msg":"Fatal"}')).toBe(
        "The container exited with code 14.",
    );
    expect(ended("CANCELLED")).toBe("Its Deployment was cancelled.");
    expect(ended("SUPERSEDED")).toBe("Its Deployment ended without a reason.");
});
