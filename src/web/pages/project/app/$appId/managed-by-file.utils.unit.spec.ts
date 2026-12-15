import { changedFields } from "./managed-by-file.utils";

it("names each changed form field as fastploy.yaml does, expanding the ones a form edits as one", () => {
    const aliases = { probe: ["healthChechHttpGetPath", "healthCheckTcpPort"] };
    expect(changedFields({ probe: true, startCommand: true }, aliases)).toEqual([
        "healthChechHttpGetPath",
        "healthCheckTcpPort",
        "startCommand",
    ]);
    expect(changedFields({})).toEqual([]);
});
