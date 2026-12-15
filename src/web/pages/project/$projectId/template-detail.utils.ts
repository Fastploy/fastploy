import type { TemplateOption } from "@/shared/model/app-template.model";

/**
 * "Version 9.7 · Relational SQL database", the New menu's line under a database's name: the version it is added on,
 * the recommended one, beside what it is for.
 */
export function templateDetail({ versions, description }: TemplateOption) {
    const version = versions.find(({ recommended }) => recommended) ?? versions[0];
    return version ? `Version ${version.value} · ${description}` : description;
}
