/** What a Server reports about its kernels and pending restart, as its security report holds them. */
type RestartFacts = {
    kernel: { running: string; newestInstalled: string; installed?: string[] };
    restartRequired: { required: boolean; packages: string[] };
};

/**
 * The kernel a restart boots: the newest one installed that never failed Fastploy's check on any Server, or null
 * when none qualifies. It may be older than the running kernel, when the running kernel failed.
 */
export function bootTarget(kernel: RestartFacts["kernel"], failed: ReadonlySet<string>) {
    const installed = kernel.installed?.length ? kernel.installed : [kernel.newestInstalled, kernel.running];
    return (
        installed
            .filter((release) => release && !failed.has(release))
            .sort((left, right) => compareKernels(right, left))[0] ?? null
    );
}

/**
 * Whether a restart would change anything: boot another kernel, or load packages that wait for one. A package
 * restart that only installed kernels Fastploy will not boot is not counted.
 */
export function needsRestart(report: RestartFacts | undefined, failed: ReadonlySet<string>) {
    if (!report) return false;
    const target = bootTarget(report.kernel, failed);
    if (target && target !== report.kernel.running) return true;
    const { required, packages } = report.restartRequired;
    return required && (packages.length === 0 || packages.some((name) => !name.startsWith("linux-")));
}

/** Orders kernel releases such as "7.0.0-42-generic" by their numbers, as the boot loader does. */
export function compareKernels(left: string, right: string) {
    const numbers = (release: string) => (release.match(/\d+/g) ?? []).map(Number);
    const [a, b] = [numbers(left), numbers(right)];
    for (let index = 0; index < Math.min(a.length, b.length); index++) {
        if (a[index] !== b[index]) return a[index] - b[index];
    }
    return a.length - b.length;
}

/** The kernels a Server's restarts skip: those that failed Fastploy's check on any Server, and one that did not boot on it. */
export function skippedKernels(
    failed: ReadonlySet<string>,
    unbootable: string | null | undefined,
): ReadonlySet<string> {
    return unbootable ? new Set([...failed, unbootable]) : failed;
}

/** What a restart that came back on another kernel than the one it named tells. */
export function unbootableKernelNote(kernel: string, running: string, server = "this Server") {
    return `Kernel ${kernel} didn't boot on ${server}; it keeps running kernel ${running}.`;
}
