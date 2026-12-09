// Re-encrypts every stored secret with FP_ENCRYPTION_KEY, reading those still under FP_ENCRYPTION_KEY_PREVIOUS.
// In the production container:
//   node dist/reencrypt-secrets.js           rewrite them, and report what is left
//   node dist/reencrypt-secrets.js --check   only report; exits 1 while any value needs the previous key
import "@/server/config/runtime-env";
import dataAccess from "@/server/adapters/db.client";
import encryptionKeyRotationService, { describeReports } from "@/server/platform/encryption-key-rotation.service";

const check = process.argv.includes("--check");
encryptionKeyRotationService
    .reencryptAll({ check })
    .then((reports) => {
        const { text, ok } = describeReports(reports, check);
        console.log(text);
        process.exitCode = ok ? 0 : 1;
    })
    .catch((error: unknown) => {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
    })
    .then(() => dataAccess.client.$disconnect())
    .catch((error: unknown) => {
        console.error("Could not disconnect from the database:", error);
        process.exitCode = 1;
    });
