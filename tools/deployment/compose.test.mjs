import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "vitest";
import YAML from "yaml";

const read = (file) => readFileSync(new URL(`../../${file}`, import.meta.url), "utf8");
const { services, volumes } = YAML.parse(read("deploy/docker-compose.yml"), { merge: true });
const roles = { "fastploy-migrate": "migrate", fastploy: "api", "fastploy-worker": "worker" };
const GIB = 1024 ** 3;
const bytes = (limit) => {
    const [, amount, unit] = /^(\d+)([mg])$/.exec(limit);
    return Number(amount) * (unit === "g" ? GIB : 1024 ** 2);
};

test("production runs one image as a one-shot migrate step, then the API and the worker", () => {
    const images = new Set(Object.keys(roles).map((name) => services[name].image));
    assert.equal(images.size, 1);
    for (const [name, role] of Object.entries(roles)) assert.equal(services[name].environment.FP_ROLE, role, name);

    assert.equal(services["fastploy-migrate"].restart, "no");
    assert.equal(services["fastploy-migrate"].healthcheck.disable, true);
    for (const name of ["fastploy", "fastploy-worker"]) {
        assert.equal(services[name].restart, "unless-stopped");
        assert.deepEqual(services[name].depends_on["fastploy-migrate"], {
            condition: "service_completed_successfully",
        });
        assert.deepEqual(services[name].volumes, services["fastploy-migrate"].volumes);
        assert.equal(services[name].environment.FP_LOG_FORMAT, "json");
    }
    assert.ok("fastploy-tmp" in volumes);
    // deploy.sh compares the stable secrets with those of the container named fastploy, which stays the API.
    assert.match(read("deploy/deploy.sh"), /com\.docker\.compose\.service=fastploy\b/);
    assert.match(read("deploy/deploy.sh"), /up --detach --wait .*--remove-orphans/);
});

test("an upgrade takes a changed auth-secret once, with the marker its runbook makes", () => {
    const deploy = read("deploy/deploy.sh");
    assert.match(deploy, /cmp -s "\$current\/auth-secret" .* \|\| \[ -e "\$rotate_auth_secret" \] \|\|\n\s+fail /);
    // Removed only once the new secret is installed, so a deployment refused before that can run again.
    assert.ok(deploy.indexOf('rm -f "$rotate_auth_secret"') > deploy.indexOf('"$incoming"/secrets/* "$root/secrets/"'));
    assert.match(read("docs/security-incident-response.md"), /touch \/opt\/fastploy\/rotate-auth-secret/);
});

test("the worker reaches Compute through the API's Agent gateway, and never starts one of its own", () => {
    const api = services.fastploy;
    const worker = services["fastploy-worker"];
    assert.deepEqual(api.networks.default.aliases, ["fastploy-agent-gateway"]);
    assert.equal(api.environment.FP_GATEWAY_INTERNAL_LISTEN_ADDRESS, "0.0.0.0:3901");
    // Each session records this address, and the worker delivers through it: never the API container's loopback.
    assert.equal(api.environment.FP_AGENT_GATEWAY_INTERNAL_URL, "http://fastploy-agent-gateway:3901");
    // cloudflared's connections arrive through the published port; only they, and Cloudflare, set CF-Connecting-IP.
    assert.equal(api.environment.FP_AGENT_GATEWAY_TRUSTED_PROXIES, "default-gateway,127.0.0.1/32");
    assert.deepEqual(api.ports, ["127.0.0.1:3850:3850"]);
    assert.equal(worker.environment.FP_START_AGENT_GATEWAY, "false");
    assert.equal(worker.environment.FP_AGENT_GATEWAY_INTERNAL_URL, "http://fastploy-agent-gateway:3901");
    assert.equal(worker.ports, undefined);
    // The worker rides through a restart of the API by itself: work the gateway could not deliver goes at its next
    // pass (agent-work.service.ts), so nothing restarts it with the API, which would only interrupt its work.
    assert.equal(worker.depends_on.fastploy, undefined);
    // deploy.sh refuses a Compose too old for the file before anything changes.
    assert.match(read("deploy/deploy.sh"), /docker compose version --short/);
    assert.match(worker.healthcheck.test.at(-1), /\/tmp\/fastploy-worker-alive -mmin -1/);
});

test("the roles fit the 8 GB host and PostgreSQL's 200 connections, as deploy/README.md budgets them", () => {
    const limits = Object.keys(roles).map((name) => bytes(services[name].mem_limit));
    assert.deepEqual(limits, [0.75 * GIB, 2 * GIB, 1.5 * GIB]);

    const pool = (name) => Number(services[name].environment.DATABASE_CONNECTION_LIMIT);
    // The code's own caps, so the budget cannot pass while the code holds more.
    const constant = (file, name) => Number(new RegExp(`export const ${name} = (\\d+);`).exec(read(file))?.[1]);
    const locks = constant("src/server/utils/pg-lock.utils.ts", "MAX_LOCK_CONNECTIONS");
    const leases = constant("src/server/utils/lease.utils.ts", "LEASE_CONNECTIONS");
    assert.equal(locks, 10);
    assert.equal(leases, 2);
    assert.match(read("src/server/utils/pg-lock.utils.ts"), /they nest at most two deep/);
    // Per process: Prisma's pool, the short advisory locks with one nested in each, leases, LISTEN and NOTIFY.
    const perProcess = (name) => pool(name) + 2 * locks + leases + 2;
    const api = perProcess("fastploy") + 2;
    const worker = perProcess("fastploy-worker") + 10 + 1;
    const others = 30 + 3;
    assert.equal(pool("fastploy-migrate"), 2);
    assert.ok(api + worker + others <= 150, `${api} + ${worker} + ${others}`);
    assert.deepEqual(services.postgres.command.slice(0, 3), ["postgres", "-c", "max_connections=200"]);
    const readme = read("deploy/README.md");
    assert.match(readme, /\| `fastploy-worker` \| `worker` \| .* \| 1\.5 GiB \| 10, one copy \|/);
    assert.match(readme, /at most about 114 of 200/);
});

test("PostgreSQL archives its WAL at least every 30 seconds, through the image's fastploy-wal", () => {
    const settings = Object.fromEntries(
        services.postgres.command
            .filter((_, index, all) => all[index - 1] === "-c")
            .map((setting) => [setting.slice(0, setting.indexOf("=")), setting.slice(setting.indexOf("=") + 1)]),
    );
    assert.equal(settings.archive_mode, "on");
    assert.equal(settings.archive_timeout, "30");
    assert.equal(settings.archive_command, "fastploy-wal push %p %f");
    assert.equal(settings.restore_command, "fastploy-wal fetch %f %p");
    assert.equal(settings.wal_recycle, "off");
    assert.match(read("infra/postgres/Dockerfile"), /COPY --chmod=0755 fastploy-wal \/usr\/local\/bin\/fastploy-wal/);
    const wal = services.postgres.volumes.find((volume) => volume.target === "/run/fastploy-wal");
    assert.match(wal.source, /^\$\{FP_WAL_DIR:\?/);
    assert.deepEqual(wal, {
        type: "bind",
        source: wal.source,
        target: "/run/fastploy-wal",
        read_only: true,
        bind: { create_host_path: false },
    });
    // deploy.sh writes the archive's configuration before Compose starts PostgreSQL with it.
    const deploy = read("deploy/deploy.sh");
    assert.ok(deploy.indexOf('backup.sh" wal-config') < deploy.indexOf("up --detach --wait --wait-timeout"));
});
