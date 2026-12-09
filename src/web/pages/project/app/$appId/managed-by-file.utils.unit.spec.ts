import { changedFields } from "./managed-by-file.utils";

it("names each changed form field as fastploy.yaml does, expanding the ones a form edits as one", () => {
    const aliases = { containerCommand: ["containerCommand", "containerEntrypointJson"] };
    expect(changedFields({ containerCommand: true, containerArgs: [{ value: true }] }, aliases)).toEqual([
        "containerCommand",
        "containerEntrypointJson",
        "containerArgs",
    ]);
    expect(changedFields({})).toEqual([]);
});
