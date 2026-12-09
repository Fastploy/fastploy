import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "vitest";

const require = createRequire(import.meta.url);
const DockerModem = require("docker-modem");

test("docker-modem uses the WHATWG URL API on remote connections", async () => {
    const deprecations = [];
    const captureWarning = (warning) => {
        if (warning.code === "DEP0169") deprecations.push(warning);
    };
    process.on("warning", captureWarning);
    try {
        const modem = new DockerModem({ host: "127.0.0.1", port: 1, connectionTimeout: 100 });
        await new Promise((resolve) => modem.dial({ method: "GET", path: "/_ping" }, resolve));
        await new Promise((resolve) => setImmediate(resolve));
    } finally {
        process.off("warning", captureWarning);
    }

    assert.deepEqual(deprecations, []);
});
