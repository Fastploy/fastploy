export const DEFAULT_PGDATA = "/var/lib/fp-postgres/data";

export const upgradeTaskSource = (upgradeId: string) => `postgres-upgrade-${upgradeId}`;
export const isUpgradeTask = (source: string) => source.startsWith("postgres-upgrade-");

const FAILURE_LINE = /^(fastploy-upgrade-postgres: |FATAL|ERROR|fatal|Your installation|There seems to be|could not )/;

/** pg_upgrade wraps a sentence over lines, each next line starting in lower case. */
function failureReasons(output: string): string[] {
    const reasons: string[] = [];
    let open = false;
    for (const line of output.split("\n").map((text) => text.trim())) {
        if (FAILURE_LINE.test(line)) {
            reasons.push(line.replace(/^fastploy-upgrade-postgres: /, ""));
            open = !line.endsWith(".");
        } else if (open && /^[a-z]/.test(line)) {
            reasons[reasons.length - 1] += ` ${line}`;
            open = !line.includes(".");
        } else open = false;
    }
    return reasons.map((reason) => reason.replace(/^(.*?)\.(\s.*)?$/, "$1"));
}

export function upgradeFailureReason(task: { error: string | null; output: string | null; lost: boolean }): string {
    if (task.lost) return "The Server restarted or lost the upgrade while it ran.";
    const said = failureReasons(task.output ?? "").slice(-2);
    if (said.length > 0) return said.join(". ");
    return task.error ?? "The upgrade stopped without saying why.";
}
