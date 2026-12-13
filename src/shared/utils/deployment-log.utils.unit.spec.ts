import { friendlyDeploymentLog } from "./deployment-log.utils";

describe("friendlyDeploymentLog", () => {
    it("hides what only matters when debugging", () => {
        expect(friendlyDeploymentLog("#13 [auth] sharing credentials for registry.fastploy.internal")).toBeUndefined();
    });

    it("rewrites Fastploy's own lines that name IDs", () => {
        expect(friendlyDeploymentLog("Deployment 2f1c for App app-web-0a05f4ae")).toBe("Deployment started.");
        expect(friendlyDeploymentLog("Latest remote git hash: e68016c9c677afe5e50f079d284f98b70465104f")).toBe(
            "Deploying commit e68016c.",
        );
        expect(friendlyDeploymentLog("Build b0a05f4ae7492 queued.")).toBe("Build queued.");
        expect(friendlyDeploymentLog("Configured 1 Storage Volumes.")).toBe("Configured 1 Storage Volumes.");
    });

    it("keeps what the App's build commands printed and drops BuildKit's bookkeeping", () => {
        const lines = [
            "#1 resolve image config for docker-image://ghcr.io/railwayapp/railpack-frontend:v0.39.0@sha256:db24dc37",
            "#1 DONE 0.6s",
            "#2 sha256:55afa1ecc21d2bb5e5045f32dafee56272ffd89860bac26f6c32123439af26a4 3.85MB / 3.85MB 0.1s done",
            "#2 extracting sha256:55afa1ecc21d2bb5e5045f32dafee56272ffd89860bac26f6c32123439af26a4 0.2s done",
            "#16 copy package-lock.json",
            "#18 npm install",
            "#18 6.062 added 91 packages, and audited 92 packages in 6s",
            "#21 3.412 2026-09-19T05:45:09.448Z WARN [Better Auth]: Base URL could not be determined.",
            "#18 6.062",
            "#18 ...",
            '#21 ERROR: process "/bin/sh -c npm run build" did not complete successfully: exit code: 1',
            "#24 exporting manifest sha256:583627b4 done",
            "#12 pushing manifest for registry.fastploy.internal/app-web:build@sha256:e9fdfc858410",
        ];
        expect(lines.map(friendlyDeploymentLog)).toEqual([
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            "▸ npm install",
            "added 91 packages, and audited 92 packages in 6s",
            "WARN [Better Auth]: Base URL could not be determined.",
            "",
            undefined,
            'ERROR: process "/bin/sh -c npm run build" did not complete successfully: exit code: 1',
            undefined,
            undefined,
        ]);
    });

    it("leaves out that a first build has no cache to read yet, but not a cache that could not be read", () => {
        const importer = "ERROR: failed to configure registry cache importer:";
        const cache = "registry.fastploy.internal/app-web:buildcache";
        expect(
            [
                `#5 importing cache manifest from ${cache}`,
                `#5 ${importer} ${cache}: not found`,
                ` > importing cache manifest from ${cache}:`,
            ].map(friendlyDeploymentLog),
        ).toEqual([undefined, undefined, undefined]);
        expect(friendlyDeploymentLog(`#5 ${importer} failed to do request: connection refused`)).toBe(
            `${importer} failed to do request: connection refused`,
        );
    });

    it("removes internal addresses from build output", () => {
        expect(friendlyDeploymentLog("connect to 10.43.0.7:5432 refused")).toBe("connect to port 5432 refused");
    });

    it("keeps a failed push readable: the registry URL goes as a whole, and the reason stays", () => {
        expect(
            friendlyDeploymentLog(
                "#13 13.28 error: unexpected status from POST request to http://10.192.7.2:5000/v2/app-web-a8c8cfb6/blobs/uploads/: 500 Internal Server Error",
            ),
        ).toBe("error: unexpected status from POST request to the Fastploy registry: 500 Internal Server Error");
    });

    it("says why a build failed without naming it", () => {
        expect(friendlyDeploymentLog("[ERROR] Build b0a05f4ae7492 failed: The build failed: exit code 1")).toBe(
            "[ERROR] The build failed: exit code 1",
        );
    });
});
