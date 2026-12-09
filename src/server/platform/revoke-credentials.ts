// Loads the mounted secrets and DATABASE_URL before the database client reads them.
import "@/server/config/runtime-env";
import emergencyRevocationService from "@/server/platform/emergency-revocation.service";

/**
 * Revokes every session, API key, pending CLI login, Deploy hook URL, Zeeli Vault signing key and pending verification
 * at once.
 */
const CONFIRMATION = "--yes-revoke-every-credential";

async function main(args: string[]) {
    if (!args.includes(CONFIRMATION)) {
        console.error(
            `This signs everyone out and revokes every API key, Deploy hook URL and Zeeli Vault signing key. Run it again with ${CONFIRMATION}, and --reset-two-factor after a new BETTER_AUTH_SECRET.`,
        );
        return 2;
    }
    const report = await emergencyRevocationService.revokeAll({ resetTwoFactor: args.includes("--reset-two-factor") });
    console.log(emergencyRevocationService.format(report));
    return 0;
}

main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error: unknown) => {
        console.error(error);
        process.exit(1);
    },
);
