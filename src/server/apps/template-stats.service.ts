import type { TemplateOption, TemplateStats } from "@/shared/model/app-template.model";
import dataAccess from "../adapters/db.client";

/** Below this many deploys a success rate misleads, so a template shows no stats until it has them. */
export const MIN_TEMPLATE_DEPLOYS = 10;

class TemplateStatsService {
    /** Only counts leave here, never which Organization's Apps they are. */
    async withStats(options: TemplateOption[]): Promise<TemplateOption[]> {
        const stats = await this.compute();
        return options.map((option) => (stats[option.name] ? { ...option, stats: stats[option.name] } : option));
    }

    /** A Deployment another one replaced before it finished counts as neither. */
    async compute(): Promise<Record<string, TemplateStats>> {
        // ponytail: loads each template App's finished statuses; aggregate in SQL once that grows past a few MB.
        const apps = await dataAccess.client.app.findMany({
            where: { templateName: { not: null }, previewSourceAppId: null },
            select: {
                templateName: true,
                deployments: {
                    where: { status: { in: ["APPLIED", "ERROR"] } },
                    orderBy: { sequence: "asc" },
                    take: 1,
                    select: { status: true },
                },
            },
        });
        const totals = new Map<string, { deploys: number; succeeded: number }>();
        for (const { templateName, deployments } of apps) {
            const first = deployments[0];
            if (!templateName || !first) continue;
            const total = totals.get(templateName) ?? { deploys: 0, succeeded: 0 };
            total.deploys++;
            if (first.status === "APPLIED") total.succeeded++;
            totals.set(templateName, total);
        }
        return Object.fromEntries(
            [...totals]
                .filter(([, { deploys }]) => deploys >= MIN_TEMPLATE_DEPLOYS)
                .map(([name, { deploys, succeeded }]) => [name, { deploys, successRate: succeeded / deploys }]),
        );
    }
}

const templateStatsService = new TemplateStatsService();
export default templateStatsService;
