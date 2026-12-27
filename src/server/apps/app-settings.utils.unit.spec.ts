import { ServiceException } from "@/shared/model/service.exception.model";
import { type AppSettings, assertAppSettings, assertVolumeSettings, maximumReplicas } from "./app-settings.utils";

const autoscaling = {
    autoscalingEnabled: true,
    autoscalingMinReplicas: 1,
    autoscalingMaxReplicas: 3,
    cpuReservation: 100,
};

describe("assertAppSettings", () => {
    it("accepts an App with only its defaults", () => {
        expect(() => assertAppSettings({})).not.toThrow();
        expect(() => assertAppSettings({ ...autoscaling, appVolumes: [{ sharedAccess: true }] })).not.toThrow();
        expect(() =>
            assertAppSettings({
                sourceType: "GITHUB",
                buildMethod: "DOCKERFILE",
                dockerfilePath: "apps/web/Dockerfile",
            }),
        ).not.toThrow();
    });

    it.each<[AppSettings, string]>([
        [
            { ...autoscaling, autoscalingMaxReplicas: 1, autoscalingMinReplicas: 2 },
            "Maximum Replicas must be greater than or equal to Minimum Replicas.",
        ],
        [
            { ...autoscaling, autoscalingMinReplicas: 0 },
            "Maximum Replicas must be greater than or equal to Minimum Replicas.",
        ],
        [
            { ...autoscaling, cpuReservation: null },
            "Autoscaling needs a CPU reservation: its CPU target is a share of the CPU each Replica reserves.",
        ],
        [{ appType: "POSTGRES", sourceType: "CONTAINER", replicas: 2 }, "Database Apps support one replica."],
        [{ appType: "REDIS", sourceType: "CONTAINER", ...autoscaling }, "Database Apps support one replica."],
        [{ replicas: 2, appVolumes: [{ sharedAccess: false }] }, "Several replicas need every Volume to be shared."],
        [{ ...autoscaling, appVolumes: [{ sharedAccess: false }] }, "Several replicas need every Volume to be shared."],
        [{ startCommand: 'sh -c "npm start' }, "Close every quote in the command"],
        [{ startCommand: "node server.js \\" }, "Close every quote in the command"],
        [{ appType: "MYSQL", sourceType: "GITHUB" }, "Only application workloads can use Git sources."],
        [{ appType: "MYSQL" }, "Only application workloads can use Git sources."],
        [{ buildMethod: "DOCKERFILE", dockerfilePath: "" }, "Enter the Dockerfile's path in the repository."],
        [{ dockerfilePath: "../Dockerfile" }, "Dockerfile path must be a file inside the repository."],
        [{ rootDirectory: "/etc" }, "Root directory must be a folder inside the repository."],
        [{ dockerBuildContext: "a\\b" }, "Build context must be a relative path within the repository."],
        [{ dockerBuildTarget: "-stage" }, "Enter a Dockerfile stage name."],
        [{ dockerBuildArgs: '{"1BAD":"x"}' }, "Enter a JSON object with valid argument names and string values."],
        [{ dockerBuildArgs: "{" }, "Enter a JSON object with valid argument names and string values."],
        [{ watchPaths: ["apps/../secret"] }, "Paths are relative to the repository root, like apps/web/**."],
        [{ watchPaths: Array.from({ length: 51 }, (_, i) => `p${i}`) }, "Paths are relative to the repository root"],
        [{ watchPaths: ["x".repeat(257)] }, "Paths are relative to the repository root"],
    ])("refuses %j", (settings, message) => {
        expect(() => assertAppSettings(settings)).toThrow(ServiceException);
        expect(() => assertAppSettings(settings)).toThrow(message);
    });

    it("lets a container database keep one replica and accepts a Dockerfile build of a container App", () => {
        expect(() => assertAppSettings({ appType: "POSTGRES", sourceType: "CONTAINER", replicas: 1 })).not.toThrow();
        expect(() =>
            assertAppSettings({ sourceType: "CONTAINER", buildMethod: "DOCKERFILE", dockerfilePath: "" }),
        ).not.toThrow();
        expect(() => assertAppSettings({ dockerBuildArgs: '{"NODE_ENV":"production"}' })).not.toThrow();
    });

    it("counts autoscaling's maximum as the replicas an App runs", () => {
        expect(maximumReplicas({})).toBe(1);
        expect(maximumReplicas({ replicas: 2 })).toBe(2);
        expect(maximumReplicas({ replicas: 1, autoscalingEnabled: true })).toBe(3);
        expect(maximumReplicas({ replicas: 1, autoscalingEnabled: true, autoscalingMaxReplicas: 5 })).toBe(5);
    });
});

describe("assertVolumeSettings", () => {
    const previous = { size: 2_048, sharedAccess: false };

    it("returns whether all replicas share the volume, keeping an existing volume's choice", () => {
        expect(assertVolumeSettings({ sharedAccess: true }, undefined, {})).toBe(true);
        expect(assertVolumeSettings({}, undefined, {})).toBe(false);
        expect(assertVolumeSettings({ size: 4_096, sharedAccess: true }, previous, {})).toBe(false);
    });

    it("lets a Volume whose growth its Server refused go back down to the image it made", () => {
        const refusedGrowth = { size: 51_200, imageSize: 10_240, sharedAccess: false };
        expect(assertVolumeSettings({ size: 20_480 }, refusedGrowth, {})).toBe(false);
        expect(() => assertVolumeSettings({ size: 5_120 }, refusedGrowth, {})).toThrow(
            "this one has 10 GB on its Server",
        );
    });

    it("lets a Volume that grew by itself keep the size it was given", () => {
        const grown = { size: 2_048, imageSize: 6_144, sharedAccess: false };
        expect(assertVolumeSettings({ size: 2_048 }, grown, {})).toBe(false);
        expect(() => assertVolumeSettings({ size: 1_024 }, grown, {})).toThrow("this one has 2 GB");
    });

    it.each<
        [Parameters<typeof assertVolumeSettings>[0], Parameters<typeof assertVolumeSettings>[1], AppSettings, string]
    >([
        [
            { size: 1_024 },
            previous,
            {},
            "A Volume can't shrink, and this one has 2 GB on its Server. Choose that size or more.",
        ],
        [{ size: 1_024 }, { ...previous, size: 4_194_304 }, {}, "this one has 4 TB on its Server"],
        [{}, undefined, { replicas: 2 }, "all of them must mount its Volume. Set Mounted by to All replicas."],
        [{}, previous, autoscaling, "all of them must mount its Volume. Set Mounted by to All replicas."],
        [{ shareWithOtherApps: true }, undefined, {}, "Other Apps can attach only a Volume all Replicas mount."],
    ])("refuses %j over %j", (volume, stored, app, message) => {
        expect(() => assertVolumeSettings(volume, stored, app)).toThrow(message);
    });
});
