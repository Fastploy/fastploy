import type { App } from "@prisma/client";

const mocks = vi.hoisted(() => ({
    ports: vi.fn(),
    deployments: vi.fn(),
    readFile: vi.fn(),
    inspect: vi.fn(),
    savePort: vi.fn(),
}));
vi.mock("../adapters/db.client", () => ({
    default: { client: { appPort: { findMany: mocks.ports }, appDeployment: { count: mocks.deployments } } },
}));
vi.mock("../builds/git.service", () => ({ default: { readFile: mocks.readFile } }));
vi.mock("../deployments/image-pull.service", () => ({ default: { inspect: mocks.inspect } }));
vi.mock("./app.service", () => ({ default: { savePort: mocks.savePort } }));

import exposedPortService from "./exposed-port.service";

const startingPort = { id: "port-1", appId: "app-1", port: 80, protocol: "TCP" };
const gitApp = (patch: Partial<App> = {}) =>
    ({ id: "app-1", buildMethod: "AUTOMATIC", rootDirectory: null, dockerfilePath: null, ...patch }) as App;
const source = { id: "app-1", sourceType: "GIT", gitUrl: "https://git.example.com/r.git", gitBranch: "main" };

beforeEach(() => {
    vi.clearAllMocks();
    mocks.ports.mockResolvedValue([startingPort]);
    mocks.deployments.mockResolvedValue(0);
    mocks.readFile.mockResolvedValue("FROM node:22 AS build\nEXPOSE 9000\nFROM node:22-alpine\nEXPOSE 3000\n");
});

describe("adoptFromDockerfile", () => {
    it("moves a new App to the port its Dockerfile's final stage exposes", async () => {
        await exposedPortService.adoptFromDockerfile(gitApp({ rootDirectory: "api" }), source as never);

        expect(mocks.readFile).toHaveBeenCalledWith(source, "api/Dockerfile");
        expect(mocks.savePort).toHaveBeenCalledWith({ id: "port-1", appId: "app-1", port: 3000 });
    });

    it("reads the Dockerfile a Dockerfile build names", async () => {
        await exposedPortService.adoptFromDockerfile(
            gitApp({ buildMethod: "DOCKERFILE", dockerfilePath: "./docker/web.Dockerfile" }),
            source as never,
        );

        expect(mocks.readFile).toHaveBeenCalledWith(source, "./docker/web.Dockerfile");
    });

    it("keeps the port of an App that deployed, has its own ports, or builds without a Dockerfile", async () => {
        mocks.deployments.mockResolvedValueOnce(1);
        await exposedPortService.adoptFromDockerfile(gitApp(), source as never);
        mocks.ports.mockResolvedValueOnce([{ ...startingPort, port: 8080 }]);
        await exposedPortService.adoptFromDockerfile(gitApp(), source as never);
        mocks.readFile.mockResolvedValueOnce(undefined);
        await exposedPortService.adoptFromDockerfile(gitApp(), source as never);
        mocks.readFile.mockRejectedValueOnce(new Error("Git authentication failed."));
        await exposedPortService.adoptFromDockerfile(gitApp(), source as never);
        await exposedPortService.adoptFromDockerfile(gitApp({ buildMethod: "RAILPACK" }), source as never);

        expect(mocks.savePort).not.toHaveBeenCalled();
    });
});

describe("adoptFromImage", () => {
    it("moves a new App to the first port its image exposes, and keeps it when the image can't be read", async () => {
        const app = {
            id: "app-1",
            containerImageSource: "ghcr.io/o/web:1",
            containerRegistryConnectionId: "c1",
        } as App;
        mocks.inspect.mockResolvedValueOnce({ ports: [3000, 9229] });
        await exposedPortService.adoptFromImage("organization-1", app);

        expect(mocks.inspect).toHaveBeenCalledWith("organization-1", "ghcr.io/o/web:1", "c1");
        expect(mocks.savePort).toHaveBeenCalledWith({ id: "port-1", appId: "app-1", port: 3000 });

        mocks.savePort.mockClear();
        mocks.inspect.mockRejectedValueOnce(new Error("unreachable"));
        await exposedPortService.adoptFromImage("organization-1", app);
        mocks.inspect.mockResolvedValueOnce({ ports: [] });
        await exposedPortService.adoptFromImage("organization-1", app);
        expect(mocks.savePort).not.toHaveBeenCalled();
    });
});
