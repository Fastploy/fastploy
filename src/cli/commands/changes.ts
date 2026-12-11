import { v1Contracts } from "@/shared/contracts/v1";
import type { StagedChange } from "@/shared/model/staged-change.model";
import { type Command, confirm, flag, texts } from "../command";
import { CliError } from "../errors";
import { ENVIRONMENT_OPTION, linkedService } from "../workspace";

/** "CPU cap: 0.5 cores → 1 cores (setting:cpuLimit)", or what happened when the values stay hidden. */
function line({ key, label, kind, before, after }: StagedChange) {
    const shown = before !== undefined || after !== undefined;
    return `  ${label}: ${shown ? `${before ?? "none"} → ${after ?? "none"}` : kind} (${key})`;
}

const summary = (service: string, changes: StagedChange[]) =>
    changes.length
        ? [`${service} deploys these changes:`, ...changes.map(line)].join("\n")
        : `${service} has no changes waiting to deploy.`;

export const changesList: Command = {
    name: "changes",
    changes: false,
    summary:
        "A service's saved changes its running Deployment does not have yet, as old → new values; variables by name only",
    usage: "[service]",
    ...ENVIRONMENT_OPTION,
    async run(context, input) {
        const { client, service } = await linkedService(context, input);
        const { changes } = await client.call(v1Contracts.listAppChanges, { params: { appId: service.appId } });
        return { data: { service: service.name, changes }, text: summary(service.name, changes) };
    },
};

export const changesDiscard: Command = {
    name: "changes discard",
    changes: true,
    summary:
        "Put back what a service's running Deployment has, for the changes named with --key or for all of them; asks before deleting what was added since",
    usage: "[service]",
    options: { ...ENVIRONMENT_OPTION.options, key: { type: "string", multiple: true }, all: { type: "boolean" } },
    help: {
        ...ENVIRONMENT_OPTION.help,
        key: "A change's key, as `fastploy changes` lists it; repeat it for several",
        all: "Every change that can be put back",
    },
    async run(context, input) {
        const keys = texts(input, "key");
        if (!keys.length && !flag(input, "all"))
            throw new CliError("Name the changes with --key, or discard every one with --all.");
        const { client, service } = await linkedService(context, input);
        const { changes } = await client.call(v1Contracts.listAppChanges, { params: { appId: service.appId } });
        const wanted = new Set(keys);
        const chosen = changes.filter(({ key, discardable }) => discardable && (!wanted.size || wanted.has(key)));
        const deleted = chosen.filter(({ destructive }) => destructive);
        if (deleted.length)
            await confirm(
                context,
                `Discard ${deleted.map(({ label }) => label).join(", ")} of ${service.name}? What was added since the last deploy is deleted, with any data it holds.`,
                { service: service.name, keys: deleted.map(({ key }) => key) },
            );
        const { changes: remaining } = await client.call(v1Contracts.discardAppChanges, {
            params: { appId: service.appId },
            body: keys.length ? { keys } : {},
        });
        return {
            data: { service: service.name, discarded: chosen.map(({ key }) => key), changes: remaining },
            text: `Discarded ${chosen.length} of ${service.name}'s changes. ${summary(service.name, remaining)}`,
        };
    },
};
