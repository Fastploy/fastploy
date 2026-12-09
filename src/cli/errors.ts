/** A failed deployment exits with the code of the stage it stopped at, and waiting too long with `timeout`. */
export const ExitCode = {
    ok: 0,
    failure: 1,
    confirm: 2,
    auth: 3,
    build: 4,
    predeploy: 5,
    rollout: 6,
    timeout: 7,
} as const;

/** `code` is stable for agents; the message names the fix. */
export class CliError extends Error {
    constructor(
        message: string,
        readonly code = "failed",
        readonly exitCode: number = code === "timeout" ? ExitCode.timeout : ExitCode.failure,
        readonly details: Record<string, unknown> = {},
    ) {
        super(message);
        this.name = CliError.name;
    }
}

export function stageExitCode(stage?: string | null): number {
    if (stage === "BUILD" || stage === "IMAGE") return ExitCode.build;
    if (stage === "PREDEPLOY") return ExitCode.predeploy;
    if (stage === "ROLLOUT") return ExitCode.rollout;
    return ExitCode.failure;
}
