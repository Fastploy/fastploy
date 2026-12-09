import * as z from "zod";

/** Linux's standard signals in their numeric order, so `STOP_SIGNALS[n - 1]` is signal `n`. */
export const STOP_SIGNALS = [
    "SIGHUP",
    "SIGINT",
    "SIGQUIT",
    "SIGILL",
    "SIGTRAP",
    "SIGABRT",
    "SIGBUS",
    "SIGFPE",
    "SIGKILL",
    "SIGUSR1",
    "SIGSEGV",
    "SIGUSR2",
    "SIGPIPE",
    "SIGALRM",
    "SIGTERM",
    "SIGSTKFLT",
    "SIGCHLD",
    "SIGCONT",
    "SIGSTOP",
    "SIGTSTP",
    "SIGTTIN",
    "SIGTTOU",
    "SIGURG",
    "SIGXCPU",
    "SIGXFSZ",
    "SIGVTALRM",
    "SIGPROF",
    "SIGWINCH",
    "SIGIO",
    "SIGPWR",
    "SIGSYS",
] as const;

/**
 * The signal a stopping Replica's main process gets instead of its image's own. SIGKILL would end it before it could
 * finish and SIGSTOP would freeze it until the grace period ran out, so neither can be one.
 */
export const stopSignalZodModel = z.enum(STOP_SIGNALS).exclude(["SIGKILL", "SIGSTOP"]);

/**
 * Seconds a stopping Replica may take after its stop signal, as Compose's `stop_grace_period`: at least 1, so it
 * always has a moment to finish its writes before its replacement mounts the Volume; at most 5 minutes, so a rollout
 * that waits for it and a Server's drain, which gives up after 10, still end.
 */
export const MAX_STOP_GRACE_SECONDS = 300;
export const stopGracePeriodZodModel = z.number().int().min(1).max(MAX_STOP_GRACE_SECONDS);

export function isStopSignal(value: string) {
    return stopSignalZodModel.safeParse(value).success;
}
