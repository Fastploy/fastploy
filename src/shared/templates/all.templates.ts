import type { AppTemplateModel, TemplateOption } from "../model/app-template.model";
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

/** Without each template's settings. */
export const templateOptions: TemplateOption[] = allTemplates.map(({ name, description, iconName }) => ({
    name,
    description,
    iconName,
}));
