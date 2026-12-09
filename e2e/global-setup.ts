import { ENV_BASE_URL, ENV_DATABASE_URL, ENV_MAILPIT_URL, ENV_SEED, startEnvironment } from "./support/environment";
import { type SeedData, seed } from "./support/seed";

/**
 * Starts Fastploy once for the whole run and hands its address and seed data to the test workers through the
 * environment, which they inherit. The returned function stops it again.
 */
export default async function globalSetup() {
    let seeded: SeedData | undefined;
    const environment = await startEnvironment(async (databaseUrl) => {
        seeded = await seed(databaseUrl);
    });
    process.env[ENV_BASE_URL] = environment.baseURL;
    process.env[ENV_DATABASE_URL] = environment.databaseUrl;
    process.env[ENV_MAILPIT_URL] = environment.mailpitUrl;
    process.env[ENV_SEED] = JSON.stringify(seeded);
    return environment.stop;
}
