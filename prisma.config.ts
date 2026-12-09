import { existsSync } from "node:fs";
import { defineConfig, env } from "prisma/config";

// Development constants for local Prisma commands. An exported DATABASE_URL wins; images exclude the file.
if (existsSync(".env.development")) process.loadEnvFile(".env.development");

export default defineConfig({
    schema: "prisma/schema.prisma",
    migrations: {
        path: "prisma/migrations",
    },
    datasource: {
        url: env("DATABASE_URL"),
    },
});
