import type { AppTemplateModel } from "@/shared/model/app-template.model";
import { clickhouseAppTemplate } from "@/shared/templates/databases/clickhouse.template";
import { mariadbAppTemplate } from "@/shared/templates/databases/mariadb.template";
import { mongodbAppTemplate } from "@/shared/templates/databases/mongodb.template";
import { mysqlAppTemplate } from "@/shared/templates/databases/mysql.template";
import { postgreAppTemplate } from "@/shared/templates/databases/postgres.template";
import { redisAppTemplate } from "@/shared/templates/databases/redis.template";

const TEMPLATES: Record<string, AppTemplateModel> = {
    POSTGRES: postgreAppTemplate,
    MYSQL: mysqlAppTemplate,
    MARIADB: mariadbAppTemplate,
    MONGODB: mongodbAppTemplate,
    CLICKHOUSE: clickhouseAppTemplate,
    REDIS: redisAppTemplate,
};

/** The variables Fastploy writes when it creates a database of this type; none for an App. */
export function generatedDatabaseVariables(appType: string): string[] {
    const content = TEMPLATES[appType]?.templates[0];
    if (!content) return [];
    return [
        ...content.inputSettings.filter((setting) => setting.isEnvVar).map((setting) => setting.key),
        ...Object.keys(content.appModel.variables),
    ];
}
