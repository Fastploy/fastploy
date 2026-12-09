import { changedVariableFields } from "./env-edit.utils";

it("names the variables a save adds, removes or changes, and none it leaves alone", () => {
    const before = '# comment\nMODE=production\nKEEP=1\nGONE=x\nPEM="line one\nline two"\n';
    const after = '# other comment\n\nMODE=staging\nKEEP=1\nPEM="line one\nline three"\nNEW=2\n';
    expect(changedVariableFields(before, after).sort()).toEqual(["env.GONE", "env.MODE", "env.NEW", "env.PEM"]);
});

it("reads export and spacing as the same variable", () => {
    expect(changedVariableFields("export MODE = a", "export MODE = a")).toEqual([]);
    expect(changedVariableFields("", "")).toEqual([]);
});
