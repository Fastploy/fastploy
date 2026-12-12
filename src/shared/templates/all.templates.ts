import type { AppTemplateModel, TemplateOption } from "../model/app-template.model";
import { POSTGRES_MAJORS } from "../postgres/postgres-catalog";
import { parseImageReference } from "../utils/image-reference.utils";
import { clickhouseAppTemplate } from "./databases/clickhouse.template";
import { mariadbAppTemplate } from "./databases/mariadb.template";
import { mongodbAppTemplate } from "./databases/mongodb.template";
import { mysqlAppTemplate } from "./databases/mysql.template";
import { postgreAppTemplate } from "./databases/postgres.template";
import { redisAppTemplate } from "./databases/redis.template";

export const databaseTemplates: AppTemplateModel[] = [
    postgreAppTemplate,
    mongodbAppTemplate,
    mariadbAppTemplate,
    mysqlAppTemplate,
    clickhouseAppTemplate,
    redisAppTemplate,
];

/** Every template the New menu offers and a Project can add Apps from. */
export const allTemplates: AppTemplateModel[] = [...databaseTemplates];

/**
 * The versions a template's database runs: PostgreSQL's majors to choose from, else the release its pinned image
 * names, such as 8.10.2 of `redis:8.10.2-alpine@sha256:…`.
 */
function versionsOf({ templates: [content] }: AppTemplateModel): string[] {
    if (content?.appModel.appType === "POSTGRES") return POSTGRES_MAJORS.map(String);
    const image = content?.inputSettings.find(({ key }) => key === "containerImageSource")?.value;
    const release = parseImageReference(String(image ?? ""))?.tag?.match(/^\d+(?:\.\d+)*/)?.[0];
    return release ? [release] : [];
}

/** Without each template's settings. */
export const templateOptions: TemplateOption[] = allTemplates.map((template) => ({
    name: template.name,
    description: template.description,
    iconName: template.iconName,
    versions: versionsOf(template),
}));
