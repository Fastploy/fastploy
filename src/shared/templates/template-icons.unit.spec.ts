import { appTemplateZodModel } from "@/shared/model/app-template.model";
import { allTemplates } from "@/shared/templates/all.templates";

const IMAGE_EXTENSION = /\.(svg|png|jpg|jpeg|gif|ico|webp)$/i;
const TRUSTED_ICON_SOURCES = [
    "github.com",
    "githubusercontent.com",
    "cdn.jsdelivr.net",
    "cdn.simpleicons.org",
    "codeberg.org",
    "hub.docker.com",
    "redis.io",
    "jenkins.io",
    "sonarsource.com",
    "nodered.org",
    "plausible.io",
    "www.adminer.org",
];

describe("Templates", () => {
    it.each(allTemplates.map((template) => [template.name, template] as const))(
        "%s has a valid icon and at least one configuration",
        (_name, template) => {
            expect(appTemplateZodModel.parse(template)).toBeTruthy();
            expect(template.name.trim()).not.toBe("");
            expect(template.templates.length).toBeGreaterThan(0);

            const iconName = template.iconName ?? "";
            if (!/^https?:\/\//.test(iconName)) {
                expect(iconName).toMatch(IMAGE_EXTENSION);
                return;
            }
            const url = new URL(iconName);
            expect(url.protocol).toBe("https:");
            expect(iconName).not.toMatch(/\s/);
            expect(
                IMAGE_EXTENSION.test(url.pathname) ||
                    TRUSTED_ICON_SOURCES.some(
                        (source) => url.hostname === source || url.hostname.endsWith(`.${source}`),
                    ),
            ).toBe(true);
        },
    );

    it("has unique template names", () => {
        const names = allTemplates.map((template) => template.name);
        expect(new Set(names).size).toBe(names.length);
    });
});
