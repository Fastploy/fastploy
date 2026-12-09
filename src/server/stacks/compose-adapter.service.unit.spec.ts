import composeAdapterService from "./compose-adapter.service";

describe("ComposeAdapterService", () => {
    it("reads multiline Stack Variables and reports variables an App could not store", async () => {
        const result = await composeAdapterService.analyze(
            "variables",
            `services:
  api:
    image: nginx
    environment:
      KEY: \${KEY}
      my-var: x
`,
            "KEY='-----BEGIN-----\nline\n-----END-----'\n",
        );

        expect(result.spec?.services[0].environment.KEY).toBe("-----BEGIN-----\nline\n-----END-----");
        expect(result.issues).toContainEqual(
            expect.objectContaining({
                severity: "ERROR",
                code: "INVALID_VARIABLE",
                serviceName: "api",
                path: "my-var",
            }),
        );
    });

    it("reports invalid Stack Variables and still analyzes the rest", async () => {
        const result = await composeAdapterService.analyze(
            "variables",
            `services:
  api:
    image: nginx
    environment:
      TOKEN: \${TOKEN}
`,
            "TOKEN=abc\n1BAD=x\n",
        );

        expect(result.issues).toContainEqual(
            expect.objectContaining({
                severity: "ERROR",
                code: "INVALID_VARIABLES",
                message: expect.stringContaining('"1BAD" is not a valid variable name'),
            }),
        );
        expect(result.spec?.services[0].environment).toEqual({ TOKEN: "abc" });
    });

    it("translates a multi-service Compose definition into a canonical Stack plan", async () => {
        const result = await composeAdapterService.analyze(
            "commerce",
            `services:
  api:
    image: ghcr.io/acme/api:1.4.0
    depends_on:
      db:
        condition: service_started
    ports:
      - "8080:3000"
    environment:
      DATABASE_URL: postgres://db:5432/app
      APP_SECRET: \${APP_SECRET}
  db:
    image: postgres:17-alpine
    expose: [5432]
    volumes:
      - database:/var/lib/postgresql/data
volumes:
  database: {}
`,
            "APP_SECRET=correct-horse-battery-staple\n",
        );

        expect(result.issues).toEqual([
            expect.objectContaining({ severity: "WARNING", code: "PUBLISHED_PORT_REVIEW", serviceName: "api" }),
        ]);
        expect(result.spec?.services).toHaveLength(2);
        expect(result.spec?.services[0]).toMatchObject({
            name: "api",
            image: "ghcr.io/acme/api:1.4.0",
            dependsOn: ["db"],
            environment: {
                DATABASE_URL: "postgres://db:5432/app",
                APP_SECRET: "correct-horse-battery-staple",
            },
            environmentSources: { APP_SECRET: ["APP_SECRET"] },
            ports: [{ target: 3000, published: 8080, protocol: "TCP" }],
        });
        expect(result.spec?.services[1].volumes).toEqual([
            { source: "database", target: "/var/lib/postgresql/data", readOnly: false },
        ]);
    });

    it("maps shared Stack values only to the service environment keys that reference them", async () => {
        const result = await composeAdapterService.analyze(
            "scoped",
            `services:
  api:
    image: example/api
    environment:
      DATABASE_URL: \${DATABASE_URL}
      API_TOKEN: "prefix-\${SHARED_TOKEN}"
  worker:
    image: example/worker
    environment:
      - QUEUE_URL=redis://queue:6379
      - SHARED_TOKEN
`,
            "DATABASE_URL=postgres://db/app\nSHARED_TOKEN=secret\nUNUSED=value\n",
        );

        expect(result.issues).toEqual([]);
        expect(result.spec?.services[0]).toMatchObject({
            environment: { DATABASE_URL: "postgres://db/app", API_TOKEN: "prefix-secret" },
            environmentSources: { DATABASE_URL: ["DATABASE_URL"], API_TOKEN: ["SHARED_TOKEN"] },
        });
        expect(result.spec?.services[1]).toMatchObject({
            environment: { QUEUE_URL: "redis://queue:6379", SHARED_TOKEN: "secret" },
            environmentSources: { SHARED_TOKEN: ["SHARED_TOKEN"] },
        });
        expect(result.spec?.services[1].environment).not.toHaveProperty("DATABASE_URL");
        expect(result.spec?.services[0].environment).not.toHaveProperty("UNUSED");
    });

    it("blocks a bare Compose environment key when the Stack has no value", async () => {
        const result = await composeAdapterService.analyze(
            "missing",
            `services:
  api:
    image: example/api
    environment:
      - REQUIRED_TOKEN
`,
            "",
        );

        expect(result.issues).toContainEqual(
            expect.objectContaining({
                severity: "ERROR",
                code: "MISSING_VARIABLE",
                serviceName: "api",
                path: "REQUIRED_TOKEN",
            }),
        );
    });

    it("returns blocking findings for unsafe or lossy translations", async () => {
        const result = await composeAdapterService.analyze(
            "unsafe",
            `services:
  api_service:
    image: example/api
    privileged: true
    environment:
      TOKEN: \${TOKEN}
    volumes:
      - ./local:/data
`,
            "",
        );

        expect(result.issues.map(({ code }) => code).sort()).toEqual(
            ["BIND_MOUNT", "INVALID_SERVICE_NAME", "MISSING_VARIABLE", "UNSAFE_RUNTIME_MODE"].sort(),
        );
        expect(result.missingVariables).toEqual(["TOKEN"]);
    });

    it("normalizes Compose build context and resource limits", async () => {
        const result = await composeAdapterService.analyze(
            "builders",
            `services:
  worker:
    build:
      context: ./apps/worker
      dockerfile: Containerfile
    deploy:
      replicas: 3
      resources:
        limits:
          cpus: "1.5"
          memory: 512MiB
`,
            "",
        );

        expect(result.issues).toEqual([]);
        expect(result.spec?.services[0]).toMatchObject({
            build: { context: "./apps/worker", dockerfile: "apps/worker/Containerfile" },
            replicas: 3,
            cpuLimit: 1500,
            memoryLimit: 537,
        });
    });

    it("blocks implicit env files while preserving network membership", async () => {
        const result = await composeAdapterService.analyze(
            "networked",
            `services:
  api:
    image: example/api
    env_file: .env.production
    networks: [backend]
networks:
  backend: {}
`,
            "",
        );

        expect(result.issues).toEqual([
            expect.objectContaining({ severity: "ERROR", code: "ENV_FILE_IMPORT_REQUIRED" }),
        ]);
    });
    it("keeps array and mapping variable references, fallback references, and duplicate target precedence", async () => {
        const result = await composeAdapterService.analyze(
            "references",
            `services:
  api:
    image: example/api
    environment:
      - TOKEN
      - TOKEN=literal
      - EMPTY=
      - PAIR=\${LEFT:-fallback}-\${RIGHT:-fallback}
      - 123
  worker:
    image: example/worker
    environment:
      OPTIONAL: \${OPTIONAL:-default}
      STATIC: literal
      EMPTY: ""
`,
            "TOKEN=secret\n",
        );
        expect(result.issues).toEqual([]);
        expect(result.spec?.services[0]).toMatchObject({
            environment: { TOKEN: "literal", EMPTY: "", PAIR: "fallback-fallback" },
            environmentSources: { TOKEN: ["TOKEN"], PAIR: ["LEFT", "RIGHT"] },
        });
        expect(result.spec?.services[1].environmentSources).toEqual({ OPTIONAL: ["OPTIONAL"] });
    });

    it("reports missing values once and validates dependencies against parsed services", async () => {
        const result = await composeAdapterService.analyze(
            "dependencies",
            `services:
  api:
    image: example/api
    environment:
      TOKEN: \${TOKEN:?Token required}
    depends_on: [broken, missing]
  broken: invalid
`,
            "",
        );
        expect(result.missingVariables).toEqual(["TOKEN"]);
        expect(result.issues.filter(({ code }) => code === "MISSING_VARIABLE")).toEqual([
            { severity: "ERROR", code: "MISSING_VARIABLE", message: "Token required", path: "TOKEN" },
        ]);
        expect(result.issues.filter(({ code }) => code === "UNKNOWN_DEPENDENCY").map(({ message }) => message)).toEqual(
            [
                "Add broken as a service, or remove it from depends_on.",
                "Add missing as a service, or remove it from depends_on.",
            ],
        );
    });
});

it("never reads host environment variables, including bare build arguments", async () => {
    vi.stubEnv("COMPOSE_TENANT_TEST_SECRET", "host-only-secret");
    try {
        const result = await composeAdapterService.analyze(
            "isolation",
            `services:
  app:
    build:
      context: .
      args: [COMPOSE_TENANT_TEST_SECRET]
    environment:
      - LEAK=\${COMPOSE_TENANT_TEST_SECRET}
      - COMPOSE_TENANT_TEST_SECRET
`,
            "",
        );
        expect(JSON.stringify(result)).not.toContain("host-only-secret");
        expect(result.issues.some((issue) => issue.code === "MISSING_VARIABLE")).toBe(true);
    } finally {
        vi.unstubAllEnvs();
    }
});

it("interpolates scalar values without injecting YAML, preserves empty defaults and escaped dollars", async () => {
    const result = await composeAdapterService.analyze(
        "values",
        `services:
  app:
    image: busybox
    environment:
      VALUE: \${VALUE}
      EMPTY: \${EMPTY-default}
      FALLBACK: \${EMPTY:-fallback}
      NESTED: \${MISSING:-\${OTHER:-nested}}
      LITERAL: $$HOME
      SIMPLE: $OTHER
`,
        'VALUE="line one\\nimage: malicious"\nEMPTY=\nOTHER=provided',
    );
    expect(result.issues).toEqual([]);
    expect(result.spec?.services[0]).toMatchObject({
        image: "busybox",
        environment: {
            VALUE: "line one\nimage: malicious",
            EMPTY: "",
            FALLBACK: "fallback",
            NESTED: "provided",
            LITERAL: "$HOME",
            SIMPLE: "provided",
        },
    });
});

it("recognizes databases without replacing image, credentials, or data paths", async () => {
    const result = await composeAdapterService.analyze(
        "db",
        `services:
  database:
    image: postgres:17
    environment:
      POSTGRES_USER: existing
      POSTGRES_PASSWORD: \${PASSWORD}
    volumes: [data:/custom/data:ro]
    x-fastploy:
      volumes:
        data:
          size: 20480
volumes:
  data: {}
`,
        "PASSWORD=private",
    );
    expect(result.issues).toEqual([]);
    expect(result.spec?.services[0]).toMatchObject({
        image: "postgres:17",
        configuration: { appType: "POSTGRES" },
        environment: { POSTGRES_USER: "existing", POSTGRES_PASSWORD: "private" },
        ports: [{ target: 5432, protocol: "TCP" }],
        volumes: [{ source: "data", target: "/custom/data", size: 20480, readOnly: true }],
    });
});

it.each(["clickhouse/clickhouse-server:26.8", "clickhouse:26.8"])(
    "imports %s as ClickHouse on its HTTP port",
    async (image) => {
        const result = await composeAdapterService.analyze(
            "analytics",
            `services:
  events:
    image: ${image}
    environment:
      CLICKHOUSE_USER: events
      CLICKHOUSE_PASSWORD: secret
`,
            "",
        );
        expect(result.spec?.services[0]).toMatchObject({
            configuration: { appType: "CLICKHOUSE" },
            ports: [{ target: 8123, protocol: "TCP" }],
        });
    },
);

it("preserves build target, explicit arguments, entrypoint, exec readiness, and network membership", async () => {
    const result = await composeAdapterService.analyze(
        "runtime",
        `services:
  web:
    build:
      context: ./web
      dockerfile: Dockerfile
      target: runtime
      args: {MODE: production}
    command: node "server file.js"
    entrypoint: ["/init", "--"]
    depends_on:
      db: {condition: service_healthy}
    networks: [frontend, backend]
  db:
    image: postgres:18
    healthcheck:
      test: [CMD-SHELL, "pg_isready -U $$POSTGRES_USER"]
      interval: 10s
      timeout: 2s
      start_period: 30s
      retries: 4
    networks: [backend]
networks:
  frontend: {}
  backend: {internal: true}
`,
        "",
    );
    expect(result.issues).toEqual([]);
    expect(result.spec?.services[0]).toMatchObject({
        build: { context: "./web", target: "runtime", args: { MODE: "production" } },
        entrypoint: ["/init", "--"],
        arguments: ["node", "server file.js"],
        dependencyConditions: { db: "service_healthy" },
        networks: ["frontend", "backend"],
        internalNetwork: false,
    });
    expect(result.spec?.services[1]).toMatchObject({
        networks: ["backend"],
        internalNetwork: true,
        configuration: {
            healthCheckCommand: '["/bin/sh","-c","pg_isready -U $POSTGRES_USER"]',
            healthCheckPeriodSeconds: 10,
            healthCheckTimeoutSeconds: 2,
            healthCheckStartPeriodSeconds: 30,
            healthCheckStartIntervalSeconds: 5,
            healthCheckFailureThreshold: 4,
        },
    });
});

it("checks health at the start interval during the start period, and stops a service the way Compose does", async () => {
    const result = await composeAdapterService.analyze(
        "stopping",
        `services:
  db:
    image: postgres:18
    stop_signal: SIGINT
    stop_grace_period: 1m30s
    healthcheck:
      test: [CMD, pg_isready]
      start_period: 60s
      start_interval: 2s
`,
        "",
    );
    expect(result.issues).toEqual([]);
    expect(result.spec?.services[0].configuration).toMatchObject({
        healthCheckStartPeriodSeconds: 60,
        healthCheckStartIntervalSeconds: 2,
        stopSignal: "SIGINT",
        stopGracePeriodSeconds: 90,
    });
});

it("gives a service at least a second to stop", async () => {
    const result = await composeAdapterService.analyze(
        "instant",
        "services:\n  web:\n    image: nginx:alpine\n    stop_grace_period: 0s\n",
        "",
    );
    expect(result.issues).toEqual([]);
    expect(result.spec?.services[0].configuration?.stopGracePeriodSeconds).toBe(1);
});

it.each([
    ["INT", "SIGINT"],
    ["sigquit", "SIGQUIT"],
    ["2", "SIGINT"],
    ["SIGUSR1", "SIGUSR1"],
])("reads stop_signal %s as Docker does, as %s", async (signal, expected) => {
    const result = await composeAdapterService.analyze(
        "signal",
        `services:\n  web:\n    image: nginx:alpine\n    stop_signal: "${signal}"\n`,
        "",
    );
    expect(result.issues).toEqual([]);
    expect(result.spec?.services[0].configuration?.stopSignal).toBe(expected);
});

it.each([
    ["stop_signal: SIGNOPE", "stop_signal SIGNOPE isn't a Linux signal. Use a name such as SIGINT."],
    ["stop_signal: 99", "stop_signal 99 isn't a Linux signal. Use a name such as SIGINT."],
    [
        "stop_signal: SIGKILL",
        "stop_signal SIGKILL can't stop a service on Fastploy. Remove it, and set stop_grace_period to stop the service sooner.",
    ],
    ["stop_grace_period: 10", "stop_grace_period durations must include a unit, such as 30s."],
    ["stop_grace_period: soon", "Invalid stop_grace_period duration."],
    ["stop_grace_period: 6m", "stop_grace_period can be at most 5m: a Server's drain and a rollout wait for it."],
])("explains an invalid %s", async (setting, message) => {
    const result = await composeAdapterService.analyze(
        "invalid-stop",
        `services:\n  web:\n    image: nginx:alpine\n    ${setting}\n`,
        "",
    );
    expect(result.issues).toEqual([{ severity: "ERROR", code: "INVALID_STOP_SETTING", serviceName: "web", message }]);
});

it("blocks unsupported semantics instead of silently weakening security or persistence", async () => {
    const result = await composeAdapterService.analyze(
        "blocked",
        `services:
  db:
    image: postgres:18
    read_only: true
    deploy: {replicas: 2}
    depends_on:
      migrate: {condition: service_completed_successfully}
    networks: [external]
  migrate:
    image: busybox
    restart: "no"
networks:
  external: {external: true}
`,
        "",
    );
    expect(result.issues.map((issue) => issue.code)).toEqual(
        expect.arrayContaining([
            "UNSUPPORTED_OPTION",
            "DATABASE_REPLICAS",
            "UNSUPPORTED_DEPENDENCY",
            "UNSUPPORTED_RESTART",
        ]),
    );
    expect(result.issues.every((issue) => issue.severity === "ERROR")).toBe(true);
});

it("leaves undeclared operational settings under native App control", async () => {
    const result = await composeAdapterService.analyze("simple", "services:\n  web:\n    image: nginx:alpine\n", "");
    expect(result.spec?.services[0].configuration).toEqual({ appType: "APP" });
});

it("resolves mapping-style environment pass-through and reports missing values", async () => {
    const yaml = "services:\n  db:\n    image: postgres:17\n    environment:\n      POSTGRES_PASSWORD:\n";
    const configured = await composeAdapterService.analyze("mapping", yaml, "POSTGRES_PASSWORD=provided");
    expect(configured.issues).toEqual([]);
    expect(configured.spec?.services[0].environment).toEqual({ POSTGRES_PASSWORD: "provided" });
    expect(configured.spec?.services[0].environmentSources).toEqual({ POSTGRES_PASSWORD: ["POSTGRES_PASSWORD"] });
    const missing = await composeAdapterService.analyze("mapping", yaml, "");
    expect(missing.issues).toContainEqual(
        expect.objectContaining({ code: "MISSING_VARIABLE", path: "POSTGRES_PASSWORD" }),
    );
});

it.each(['ports: ["8080:80/sctp"]', "ports: [{target: 80, protocol: invalid}]", 'expose: ["80/sctp"]'])(
    "rejects unsupported port protocols instead of changing them to TCP: %s",
    async (ports) => {
        const result = await composeAdapterService.analyze(
            "ports",
            `services:\n  web:\n    image: nginx:alpine\n    ${ports}\n`,
            "",
        );
        expect(result.issues).toContainEqual(
            expect.objectContaining({ severity: "ERROR", code: "INVALID_PORT_PROTOCOL" }),
        );
        expect(result.spec?.services[0].ports).toEqual([]);
    },
);

it("uses the resolved replica count for Stack services and native App configuration", async () => {
    const result = await composeAdapterService.analyze(
        "replicas",
        "services:\n  web:\n    image: nginx:alpine\n    x-fastploy: {replicas: 3}\n",
        "",
    );
    expect(result.issues).toEqual([]);
    expect(result.spec?.services[0]).toMatchObject({ replicas: 3, configuration: { replicas: 3 } });
});

it("reports repeated required variables once across Compose aliases and services", async () => {
    const result = await composeAdapterService.analyze(
        "aliases",
        `x-environment: &environment
  PEXELS_API_KEY: \${PEXELS_API_KEY:?PEXELS_API_KEY is required}
  BETTER_AUTH_SECRET: \${BETTER_AUTH_SECRET:?BETTER_AUTH_SECRET is required}
services:
  web:
    image: example/web
    environment: *environment
  worker:
    image: example/worker
    environment:
      <<: *environment
`,
        "",
    );
    expect(result.missingVariables).toEqual(["BETTER_AUTH_SECRET", "PEXELS_API_KEY"]);
    expect(result.issues.filter(({ code }) => code === "MISSING_VARIABLE")).toEqual([
        { severity: "ERROR", code: "MISSING_VARIABLE", path: "PEXELS_API_KEY", message: "PEXELS_API_KEY is required" },
        {
            severity: "ERROR",
            code: "MISSING_VARIABLE",
            path: "BETTER_AUTH_SECRET",
            message: "BETTER_AUTH_SECRET is required",
        },
    ]);
});

it("keeps named and anonymous volumes and blocks host bind mounts", async () => {
    const result = await composeAdapterService.analyze(
        "volumes",
        `services:
  app:
    image: example/app
    volumes:
      - /cache
      - ./config:/etc/app
      - ~/secrets:/run/secrets
      - /srv/data:/data
      - logs:/var/log/app:ro
      - /
      - type: volume
        source: uploads
        target: /uploads
        read_only: true
      - type: volume
        target: /tmp/scratch
      - target: /
      - type: bind
        source: ./src
        target: /src
      - source: missing-target
      - 42
volumes:
  logs: {}
  uploads: {}
`,
        "",
    );

    expect(result.spec?.services[0].volumes).toEqual([
        { source: "app-cache", target: "/cache", readOnly: false },
        { source: "logs", target: "/var/log/app", readOnly: true },
        { source: "app-5", target: "/", readOnly: false },
        { source: "uploads", target: "/uploads", readOnly: true },
        { source: "app-scratch", target: "/tmp/scratch", readOnly: false },
        { source: "app-8", target: "/", readOnly: false },
    ]);
    expect(result.issues.map(({ code, message }) => `${code}: ${message}`)).toEqual([
        "BIND_MOUNT: Bind mounts such as ./config aren't supported. Use a Volume or a file mount.",
        "BIND_MOUNT: Bind mounts such as ~/secrets aren't supported. Use a Volume or a file mount.",
        "BIND_MOUNT: Bind mounts such as /srv/data aren't supported. Use a Volume or a file mount.",
        "BIND_MOUNT: Bind mounts aren't supported. Use a Volume or a file mount.",
    ]);
});

it("explains YAML mistakes by line, in plain words", async () => {
    const result = await composeAdapterService.analyze(
        "broken",
        "services:\n  web:\n    image: nginx\n   ports: [80]\n",
        "",
    );
    expect(result.issues).toContainEqual(
        expect.objectContaining({
            code: "INVALID_YAML",
            message: "Line 4: fix the indentation: entries at the same level must start in the same column.",
        }),
    );
});

it("warns when a Stack Variable lands in a command or health check instead of the environment", async () => {
    const analysis = await composeAdapterService.analyze(
        "shop",
        `services:
  cache:
    image: redis:\${TAG}
    command: ["redis-server", "--requirepass", "\${REDIS_PASSWORD}"]
    healthcheck:
      test: ["CMD-SHELL", "redis-cli -a $REDIS_PASSWORD ping && echo $$HOME"]
    environment:
      SAFE: \${REDIS_PASSWORD}
`,
        "REDIS_PASSWORD=hunter2\nTAG=8\nHOME=unused",
    );

    const warnings = analysis.issues.filter(({ code }) => code === "VARIABLE_IN_SETTINGS");
    expect(warnings.map(({ path, serviceName, severity }) => ({ path, serviceName, severity }))).toEqual([
        { path: "command", serviceName: "cache", severity: "WARNING" },
        { path: "healthcheck", serviceName: "cache", severity: "WARNING" },
    ]);
    expect(warnings[0].message).toBe(
        "command uses REDIS_PASSWORD, so its value is stored in the App's settings, where anyone who can read the App sees it. Pass secrets through environment instead.",
    );
    expect(JSON.stringify(warnings)).not.toContain("hunter2");
});
