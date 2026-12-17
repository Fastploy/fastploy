import { environmentsContracts } from "./environments";
import { projectsKey } from "./projects";

describe("saving shared variables", () => {
    it("reads every App of the Environment again, whose connections and pending changes follow them", () => {
        expect(environmentsContracts.saveSharedVariables.invalidates()).toEqual([projectsKey(), ["app", "apps"]]);
    });
});
