type RetentionPolicy = {
    retentionMode: string;
    retentionCount?: number | null;
    retentionDays?: number | null;
    keepHourly?: number | null;
    keepDaily?: number | null;
    keepWeekly?: number | null;
    keepMonthly?: number | null;
    keepYearly?: number | null;
};

type RetentionArtifact = {
    id: string;
    completedAt: Date | null;
    parentArtifactId?: string | null;
    /** Null for a Backup no check has restored yet. */
    lastVerifiedAt?: Date | null;
};

type RetentionLevel = "hourly" | "daily" | "weekly" | "monthly" | "yearly";
type RetentionCounts = Record<RetentionLevel, number>;

class BackupRetentionUtils {
    expiredArtifactIds(policy: RetentionPolicy, artifacts: RetentionArtifact[], now: Date = new Date()): string[] {
        const completed = artifacts
            .filter((artifact): artifact is RetentionArtifact & { completedAt: Date } => artifact.completedAt !== null)
            .toSorted(
                (left, right) =>
                    right.completedAt.getTime() - left.completedAt.getTime() || left.id.localeCompare(right.id),
            );
        if (completed.length <= 1) return [];
        if (policy.retentionMode === "TIME") {
            const cutoff = now.getTime() - Math.max(1, policy.retentionDays ?? 1) * 24 * 60 * 60 * 1_000;
            return completed
                .slice(1)
                .filter(({ completedAt }) => completedAt.getTime() < cutoff)
                .map(({ id }) => id);
        }
        if (policy.retentionMode === "GFS") {
            const keepIds = this.gfsKeepIds(policy, completed);
            keepIds.add(completed[0].id);
            return completed.filter(({ id }) => !keepIds.has(id)).map(({ id }) => id);
        }
        const keep = Math.max(1, policy.retentionCount ?? 14);
        return completed.slice(keep).map(({ id }) => id);
    }

    deletableArtifactIds(
        policy: RetentionPolicy,
        artifacts: RetentionArtifact[],
        protectedArtifactIds: Iterable<string> = [],
        now: Date = new Date(),
    ): string[] {
        const expiredIds = new Set(this.expiredArtifactIds(policy, artifacts, now));
        const artifactById = new Map(artifacts.map((artifact) => [artifact.id, artifact]));
        const retainedIds = artifacts.filter(({ id }) => !expiredIds.has(id)).map(({ id }) => id);
        const protectedWithAncestors = this.withAncestors(
            [...retainedIds, ...protectedArtifactIds, ...this.newestVerified(artifacts)],
            artifactById,
        );

        return artifacts
            .filter(({ id }) => expiredIds.has(id) && !protectedWithAncestors.has(id))
            .toSorted((left, right) => this.depth(right, artifactById) - this.depth(left, artifactById))
            .map(({ id }) => id);
    }

    /** So one known-good Backup remains. */
    private newestVerified(artifacts: RetentionArtifact[]): string[] {
        const verified = artifacts.filter(({ completedAt, lastVerifiedAt }) => completedAt && lastVerifiedAt);
        const newest = verified.toSorted(
            (left, right) => (right.completedAt?.getTime() ?? 0) - (left.completedAt?.getTime() ?? 0),
        )[0];
        return newest ? [newest.id] : [];
    }

    private withAncestors(ids: string[], artifactById: Map<string, RetentionArtifact>): Set<string> {
        const result = new Set<string>();
        for (const id of ids) {
            let currentId: string | null | undefined = id;
            const visited = new Set<string>();
            while (currentId && !visited.has(currentId)) {
                visited.add(currentId);
                result.add(currentId);
                currentId = artifactById.get(currentId)?.parentArtifactId;
            }
        }
        return result;
    }

    private depth(artifact: RetentionArtifact, artifactById: Map<string, RetentionArtifact>): number {
        let result = 0;
        let currentId = artifact.parentArtifactId;
        const visited = new Set<string>([artifact.id]);
        while (currentId && !visited.has(currentId)) {
            visited.add(currentId);
            result++;
            currentId = artifactById.get(currentId)?.parentArtifactId;
        }
        return result;
    }

    private gfsKeepIds(
        policy: RetentionPolicy,
        artifacts: Array<RetentionArtifact & { completedAt: Date }>,
    ): Set<string> {
        const counts: RetentionCounts = {
            hourly: Math.max(0, policy.keepHourly ?? 0),
            daily: Math.max(0, policy.keepDaily ?? 0),
            weekly: Math.max(0, policy.keepWeekly ?? 0),
            monthly: Math.max(0, policy.keepMonthly ?? 0),
            yearly: Math.max(0, policy.keepYearly ?? 0),
        };
        const cutoffs = this.gfsCutoffs(artifacts[0].completedAt, counts);
        const seen: Record<RetentionLevel, Set<string>> = {
            hourly: new Set(),
            daily: new Set(),
            weekly: new Set(),
            monthly: new Set(),
            yearly: new Set(),
        };
        const kept: RetentionCounts = { hourly: 0, daily: 0, weekly: 0, monthly: 0, yearly: 0 };
        const keepIds = new Set<string>();
        for (const artifact of artifacts) {
            const keys = this.gfsKeys(artifact.completedAt);
            for (const level of ["hourly", "daily", "weekly", "monthly", "yearly"] as const) {
                if (this.keepGfsLevel(level, artifact.completedAt, keys[level], counts, cutoffs, seen, kept)) {
                    keepIds.add(artifact.id);
                }
            }
        }
        return keepIds;
    }

    private gfsCutoffs(reference: Date, counts: RetentionCounts): Record<RetentionLevel, Date> {
        const rawCutoffs = {
            hourly: new Date(reference.getTime() - counts.hourly * 60 * 60 * 1_000),
            daily: new Date(reference.getTime() - counts.daily * 24 * 60 * 60 * 1_000),
            weekly: new Date(reference.getTime() - counts.weekly * 7 * 24 * 60 * 60 * 1_000),
            monthly: this.addUtcMonths(reference, -counts.monthly),
            yearly: this.addUtcYears(reference, -counts.yearly),
        };
        const cutoffs = { ...rawCutoffs };
        cutoffs.monthly = this.laterThanFirstEnabled(cutoffs.monthly, [[counts.yearly, cutoffs.yearly]]);
        cutoffs.weekly = this.laterThanFirstEnabled(cutoffs.weekly, [
            [counts.monthly, cutoffs.monthly],
            [counts.yearly, cutoffs.yearly],
        ]);
        cutoffs.daily = this.laterThanFirstEnabled(cutoffs.daily, [
            [counts.weekly, cutoffs.weekly],
            [counts.monthly, cutoffs.monthly],
            [counts.yearly, cutoffs.yearly],
        ]);
        cutoffs.hourly = this.laterThanFirstEnabled(cutoffs.hourly, [
            [counts.daily, cutoffs.daily],
            [counts.weekly, cutoffs.weekly],
            [counts.monthly, cutoffs.monthly],
            [counts.yearly, cutoffs.yearly],
        ]);
        return cutoffs;
    }

    private gfsKeys(at: Date): Record<RetentionLevel, string> {
        const { year: weekYear, week } = this.isoWeek(at);
        return {
            hourly: `${at.getUTCFullYear()}-${at.getUTCMonth()}-${at.getUTCDate()}-${at.getUTCHours()}`,
            daily: `${at.getUTCFullYear()}-${at.getUTCMonth()}-${at.getUTCDate()}`,
            weekly: `${weekYear}-${week}`,
            monthly: `${at.getUTCFullYear()}-${at.getUTCMonth()}`,
            yearly: `${at.getUTCFullYear()}`,
        };
    }

    private keepGfsLevel(
        level: RetentionLevel,
        at: Date,
        key: string,
        counts: RetentionCounts,
        cutoffs: Record<RetentionLevel, Date>,
        seen: Record<RetentionLevel, Set<string>>,
        kept: RetentionCounts,
    ): boolean {
        if (counts[level] === 0 || kept[level] >= counts[level] || seen[level].has(key) || at <= cutoffs[level]) {
            return false;
        }
        seen[level].add(key);
        kept[level]++;
        return true;
    }

    private laterThanFirstEnabled(base: Date, candidates: Array<[number, Date]>): Date {
        const enabled = candidates.find(([count]) => count > 0);
        return enabled ? this.later(base, enabled[1]) : base;
    }

    private later(left: Date, right: Date): Date {
        return left > right ? left : right;
    }

    private addUtcMonths(value: Date, months: number): Date {
        const result = new Date(value);
        result.setUTCMonth(result.getUTCMonth() + months);
        return result;
    }

    private addUtcYears(value: Date, years: number): Date {
        const result = new Date(value);
        result.setUTCFullYear(result.getUTCFullYear() + years);
        return result;
    }

    private isoWeek(value: Date): { year: number; week: number } {
        const date = new Date(Date.UTC(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate()));
        date.setUTCDate(date.getUTCDate() + 4 - (date.getUTCDay() || 7));
        const year = date.getUTCFullYear();
        const yearStart = new Date(Date.UTC(year, 0, 1));
        return { year, week: Math.ceil(((date.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7) };
    }
}

const backupRetentionUtils = new BackupRetentionUtils();
export default backupRetentionUtils;
