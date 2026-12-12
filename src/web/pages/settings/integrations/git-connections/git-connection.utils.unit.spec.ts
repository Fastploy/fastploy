import type { GitConnectionEditModel } from "@/shared/model/git-connection-edit.model";
import { switchHost } from "./git-connection.utils";

function fakeForm(host: string) {
    const state = { host };
    return {
        state,
        form: {
            getValues: ((key: "host") => state[key]) as never,
            setValue: ((key: "host", value: string) => {
                state[key] = value;
            }) as never,
        } as Parameters<typeof switchHost>[0],
    };
}

const cases: [string, GitConnectionEditModel["provider"], GitConnectionEditModel["provider"], string][] = [
    ["", "GENERIC", "GITHUB", "github.com"],
    ["github.com", "GITHUB", "GITLAB", "gitlab.com"],
    ["gitlab.com", "GITLAB", "GENERIC", ""],
    ["git.example.com", "GITLAB", "GITHUB", "git.example.com"],
];

it.each(cases)("moves host %j from %s to %s as %j", (host, from, to, expected) => {
    const { form, state } = fakeForm(host);
    switchHost(form, from, to);
    expect(state.host).toBe(expected);
});
