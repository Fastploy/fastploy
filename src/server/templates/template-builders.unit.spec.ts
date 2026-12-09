import { allTemplates } from "@/shared/templates/all.templates";
import { postCreateTemplateFunctions } from "./template-builders";

describe("postCreateTemplateFunctions", () => {
    it("registers post-create steps only for templates that exist", () => {
        const names = allTemplates.map(({ name }) => name);
        for (const name of postCreateTemplateFunctions.keys()) expect(names).toContain(name);
    });
});
