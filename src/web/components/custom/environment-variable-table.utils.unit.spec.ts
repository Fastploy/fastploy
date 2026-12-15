import { nameProblems } from "./environment-variable-table.utils";

it("names what is wrong with each name by its position, leaving empty and valid ones alone", () => {
    expect(nameProblems(["API_KEY", "", "9LIVES", "API_KEY", " "])).toEqual([
        undefined,
        undefined,
        "Use letters, digits and underscores, starting with a letter or underscore.",
        "Another variable has this name; the last one wins.",
        undefined,
    ]);
});
