import type { OutputOf } from "@/shared/api/client";
import type { appContracts } from "@/shared/contracts/app";

export type DependencyOverview = OutputOf<typeof appContracts.listOperatorDependencies>[number];

/** The releases newer than the pinned one; none when upstream couldn't be checked. */
export const newerOf = (dependency: DependencyOverview) => ("error" in dependency ? [] : dependency.newer);

/** Whether a newer release fixes a security issue. */
export const hasSecurityFix = (dependency: DependencyOverview) =>
    newerOf(dependency).some((release) => release.security);
