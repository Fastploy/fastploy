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

    /** By each App's first finished Deployment. One that another replaced before it finished counts as neither. */
    async compute(): Promise<Record<string, TemplateStats>> {
        const totals = await dataAccess.client.$queryRaw<({ templateName: string } & TemplateStats)[]>`
            SELECT app."templateName", count(*)::int AS "deploys",
                avg((first."status" = 'APPLIED')::int)::float8 AS "successRate"
            FROM "App" AS app
            CROSS JOIN LATERAL (
                SELECT deployment."status" FROM "AppDeployment" AS deployment
                WHERE deployment."appId" = app."id" AND deployment."status" IN ('APPLIED', 'ERROR')
                ORDER BY deployment."sequence" ASC LIMIT 1
            ) AS first
            WHERE app."templateName" IS NOT NULL AND app."previewSourceAppId" IS NULL
            GROUP BY app."templateName"
            HAVING count(*) >= ${MIN_TEMPLATE_DEPLOYS}`;
        return Object.fromEntries(totals.map(({ templateName, ...stats }) => [templateName, stats]));
    }
}

const templateStatsService = new TemplateStatsService();
export default templateStatsService;
