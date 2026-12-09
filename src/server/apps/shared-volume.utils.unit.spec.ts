import { assertSharedVolume } from "./shared-volume.utils";

const source = {
    id: "volume",
    appId: "source",
    sharedVolumeId: null,
    shareWithOtherApps: true,
    sharedAccess: true,
    app: { projectId: "project", environmentId: "env" },
};
const target = { id: "target", projectId: "project", environmentId: "env" };
it("allows explicitly shared storage within an Environment", () => {
    expect(() => assertSharedVolume(source as never, target)).not.toThrow();
});
it.each([
    { shareWithOtherApps: false },
    { sharedAccess: false },
    { sharedVolumeId: "nested" },
    { appId: "target" },
    { app: { projectId: "other", environmentId: "env" } },
    { app: { projectId: "project", environmentId: "other" } },
])("rejects invalid shared source %j", (change) => {
    expect(() => assertSharedVolume({ ...source, ...change } as never, target)).toThrow();
});
