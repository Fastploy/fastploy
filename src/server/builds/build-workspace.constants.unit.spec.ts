import { buildInputFolders, buildSourceSubPath } from "./build-workspace.constants";

describe("the folders a build reads", () => {
    it("is the root directory for automatic and Railpack builds", () => {
        expect(buildInputFolders({ buildMethod: "AUTOMATIC", rootDirectory: "apps/web/" })).toEqual(["apps/web"]);
        expect(buildInputFolders({ buildMethod: "RAILPACK", rootDirectory: null })).toEqual(["."]);
    });

    it("is a Dockerfile build's context and the Dockerfile's folder", () => {
        expect(buildInputFolders({ buildMethod: "DOCKERFILE", dockerfilePath: "./apps/web/Dockerfile" })).toEqual([
            "apps/web",
        ]);
        expect(
            buildInputFolders({
                buildMethod: "DOCKERFILE",
                dockerfilePath: "docker/web.Dockerfile",
                dockerBuildContext: ".",
            }),
        ).toEqual([".", "docker"]);
        expect(
            buildInputFolders({ buildMethod: "DOCKERFILE", dockerfilePath: "", dockerBuildContext: "apps/web" }),
        ).toEqual(["apps/web", "."]);
    });

    it("refuses a folder outside the repository", () => {
        expect(() => buildInputFolders({ buildMethod: "RAILPACK", rootDirectory: "../other" })).toThrow(
            "Build paths must stay within the repository.",
        );
        expect(buildSourceSubPath("./apps/web/")).toBe("/workspace/source/apps/web");
    });
});
