import type { AppTemplateModel, TemplateOption } from "../model/app-template.model";
import { databaseVersionsOf, defaultDatabaseSize, minimumVolumeSizeOf } from "./database-versions";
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

/** Without each template's settings, and its versions without their images. */
export const templateOptions: TemplateOption[] = allTemplates.map((template) => ({
    name: template.name,
    description: template.description,
    iconName: template.iconName,
    versions: databaseVersionsOf(template).map(({ value, label, release, recommended }) => ({
        value,
        label,
        release,
        recommended,
    })),
    size: defaultDatabaseSize(template),
    minimumVolumeSize: minimumVolumeSizeOf(template),
}));
