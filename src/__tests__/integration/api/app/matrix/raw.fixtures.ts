import type { rawContracts } from "@/shared/contracts/raw";
import type { Fixture } from "./matrix.utils";

/** The two streams that authorize in their handler name what no one may read, so they answer before they open. */
export function rawFixtures() {
    return {
        streamBuildLogs: { body: { deploymentId: "00000000-0000-4000-8000-000000000000", offset: 0 } },
        streamDeploymentStatus: {},
        streamBackupStatus: {},
        streamReplicaLogs: { body: { replicaId: "replica-of-no-one" } },
        downloadVolumeData: { query: { ticket: "forged" } },
    } satisfies Record<keyof typeof rawContracts, Fixture>;
}
