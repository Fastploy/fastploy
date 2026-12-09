import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readRecordedAgentVersion } from "./agent-version.mjs";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outputDirectory = path.join(projectRoot, ".fastploy", "agent", "bin");
const { version } = readRecordedAgentVersion(projectRoot);
const architectures = ["amd64", "arm64"];
mkdirSync(outputDirectory, { recursive: true, mode: 0o700 });

function build(output, packagePath, environment = {}) {
    execFileSync("go", ["build", "-trimpath", `-ldflags=-s -w -X main.version=${version}`, "-o", output, packagePath], {
        cwd: path.join(projectRoot, "agent"),
        env: { ...process.env, CGO_ENABLED: "0", ...environment },
        stdio: "inherit",
    });
}

build(path.join(outputDirectory, "fastploy-agent-gateway"), "./cmd/fastploy-agent-gateway");
for (const architecture of architectures) {
    build(path.join(outputDirectory, `fastploy-agent-linux-${architecture}`), "./cmd/fastploy-agent", {
        GOOS: "linux",
        GOARCH: architecture,
    });
}
console.log(`Built Agent gateway and linux/${architectures.join(", linux/")} Agents without printing credentials.`);
