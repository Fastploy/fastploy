import type { Prisma } from "@prisma/client";
import type { AgentCapability } from "@/shared/agent-protocol/v1/capabilities";
import type taskService from "../runtime/task.service";

export const testRestoreInclude = { artifact: { include: { run: { include: { policy: true } } } } } as const;
export type TestRestore = Prisma.BackupVerificationGetPayload<{ include: typeof testRestoreInclude }>;

type OwnTask = Parameters<typeof taskService.startOwn>[0];

/** Each kind of Backup says what its Test restore needs, then runs it in the throwaway Volume made for it. */
export interface TestRestoreKind {
    plan(test: TestRestore): Promise<{
        neededBytes: number;
        needs: AgentCapability[];
        /** Tried first, such as the Server that made the Backup. */
        nearServerId?: string;
        /** The PostgreSQL images it runs, which its Compute's registry must hold first. */
        postgresImages?: string[];
    }>;
    containers(test: TestRestore, volumeHandle: string): Promise<Pick<OwnTask, "main" | "sidecars">>;
}
