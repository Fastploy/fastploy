import { readFile } from "node:fs/promises";
import path from "node:path";
import type { PlaywrightWorkerOptions, WorkerFixture } from "@playwright/test";
import { GenericContainer, Wait } from "testcontainers";
import { ROOT } from "./environment";

/**
 * Chromium of the Playwright image that matches the installed `@playwright/test`, for AMD64 as the CI runners are.
 * The visual baselines are made and compared only in it: fonts, font hinting and Chromium's rasterizer differ between
 * macOS, other Linux distributions and CPU types, so a screenshot taken anywhere else would not match.
 */
export const BROWSER_IMAGE =
    "mcr.microsoft.com/playwright:v1.65.2-noble@sha256:d25b33f3d4d72b7cdc149823ebe8ced8df5d9cd2ceb543cfc92e1bfac071d2e5";
const BROWSER_PLATFORM = "linux/amd64";
const SERVER_PORT = 3000;
const PLAYWRIGHT_CORE = path.join(ROOT, "node_modules/playwright-core");

/**
 * Starts the image's browser behind `playwright run-server`, with the installed Playwright mounted read-only so the
 * server and the test runner speak the same protocol. The browser reaches the test server, which listens on this
 * machine's loopback, through the runner (`exposeNetwork`), so no port is opened to the container.
 */
async function startBrowserServer() {
    const { version } = JSON.parse(await readFile(path.join(PLAYWRIGHT_CORE, "package.json"), "utf8"));
    if (!BROWSER_IMAGE.includes(`:v${version}-`)) {
        throw new Error(
            `Playwright is ${version}, but the tests' browser image is ${BROWSER_IMAGE}. Pin the image of ` +
                `Playwright ${version} in e2e/support/browser-server.ts and update the baselines (yarn e2e:visual:update).`,
        );
    }
    return new GenericContainer(BROWSER_IMAGE)
        .withPlatform(BROWSER_PLATFORM)
        .withBindMounts([{ source: PLAYWRIGHT_CORE, target: "/opt/playwright-core", mode: "ro" }])
        .withUser("pwuser")
        .withWorkingDir("/home/pwuser")
        .withCommand([
            "node",
            "/opt/playwright-core/cli.js",
            "run-server",
            "--port",
            String(SERVER_PORT),
            "--host",
            "0.0.0.0",
        ])
        .withExposedPorts(SERVER_PORT)
        .withWaitStrategy(Wait.forLogMessage(/Listening on/))
        .withStartupTimeout(180_000)
        .start();
}

type ConnectOptions = PlaywrightWorkerOptions["connectOptions"];

/** A `connectOptions` worker fixture: the worker's own browser in the pinned image, stopped after the worker. */
export const pinnedBrowser: [WorkerFixture<ConnectOptions, object>, { scope: "worker"; timeout: number }] = [
    // biome-ignore lint/correctness/noEmptyPattern: Playwright requires a destructuring pattern, even an empty one.
    async ({}, use) => {
        const container = await startBrowserServer();
        await use({
            wsEndpoint: `ws://${container.getHost()}:${container.getMappedPort(SERVER_PORT)}/`,
            exposeNetwork: "<loopback>",
        });
        await container.stop();
    },
    { scope: "worker", timeout: 240_000 },
];
