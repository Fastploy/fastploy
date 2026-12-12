import path from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";
import { writeRegistries } from "./tools/api-areas.mjs";
import { postgresImagesValue } from "./tools/postgres-images.mjs";

// The /api/app registries are written from the area files, not committed: every run, test selection included, sees
// the areas the checkout has.
writeRegistries(import.meta.dirname);

const integration = {
    environment: "node",
    globalSetup: "src/__tests__/postgres-global-setup.ts",
    // Loopback, private ranges and Docker's socket only: a spec never reaches the internet.
    setupFiles: ["src/__tests__/no-internet-setup.ts"],
    hookTimeout: 120_000,
    // These tests query PostgreSQL. Beside the other projects of a full run, one that takes a second alone
    // passed Vitest's 5 seconds.
    testTimeout: 20_000,
};

export default defineConfig({
    plugins: [react()],
    resolve: {
        alias: {
            "@": path.resolve(import.meta.dirname, "./src"),
        },
    },
    test: {
        globals: true,
        env: {
            // Vitest sets NODE_ENV to "test" only when it is unset, so a shell or tool that exported "development"
            // ran the tests as development code, with TanStack Query's devtools in every rendered AppProviders.
            NODE_ENV: "test",
            DATABASE_URL: "postgresql://fastploy:fastploy-test@127.0.0.1:5432/fastploy_test",
            FP_ENCRYPTION_KEY: "vitest-encryption-key",
            // Every PostgreSQL image of the catalog, at one digest no registry has.
            FP_POSTGRES_IMAGES: postgresImagesValue(() => `sha256:${"0".repeat(64)}`),
        },
        projects: [
            {
                extends: true,
                test: {
                    name: "unit",
                    environment: "node",
                    pool: "threads",
                    include: ["src/**/*.spec.ts"],
                    setupFiles: [
                        "src/__tests__/no-network-setup.ts",
                        "src/__tests__/no-postgres-setup.ts",
                        "src/__tests__/react-setup.ts",
                    ],
                    exclude: ["src/__tests__/integration/**"],
                },
            },
            {
                extends: true,
                // With coverage, on a CI runner that shares its VM with five other jobs, a test that takes a second
                // alone took over Vitest's 5 seconds, which is also how long findBy queries now wait.
                test: {
                    name: "dom",
                    environment: "jsdom",
                    include: ["src/**/*.spec.tsx"],
                    setupFiles: [
                        "src/__tests__/no-network-setup.ts",
                        "src/__tests__/no-postgres-setup.ts",
                        "src/__tests__/dom-setup.ts",
                    ],
                    testTimeout: 15_000,
                },
            },
            {
                extends: true,
                // A timed-out test must not leave its stubbed TMPDIR behind for the next test. These tests scan the
                // repository and run git, which takes over 5 seconds beside the other projects of a full run.
                test: {
                    name: "tools",
                    environment: "node",
                    include: ["tools/**/*.test.mjs"],
                    unstubEnvs: true,
                    testTimeout: 20_000,
                },
            },
            {
                extends: true,
                test: { ...integration, name: "integration", include: ["src/__tests__/integration/**/*.spec.ts"] },
            },
        ],
        coverage: {
            provider: "istanbul",
            reporter: ["json"],
            reportsDirectory: "coverage",
        },
    },
});
