import * as z from "zod";
import { commandLine } from "@/shared/utils/command-words.utils";

/** How a Deployment's snapshot kept its command before it had an entrypoint and a start command, as fastploy.yaml's `command` and `args` still give it. */
export const SNAPSHOT_COMMAND_KEYS = ["containerCommand", "containerEntrypointJson", "containerArgs"] as const;

const commandList = z.array(z.string());

/** The words a JSON list holds, or undefined for text that is no list of strings, which no deploy could run. */
function wordsOf(value: unknown): string[] | undefined {
    if (typeof value !== "string") return undefined;
    try {
        const parsed = commandList.safeParse(JSON.parse(value));
        return parsed.success ? parsed.data : undefined;
    } catch {
        return undefined;
    }
}

/**
 * The entrypoint and start command that run the words a snapshot ran with, as the migration
 * `20270124090000_app_start_command` maps an App's and `commandSettings` maps fastploy.yaml's: a typed command or an entrypoint list ran in place of the image's
 * entrypoint, the arguments in place of its command, and an empty entrypoint list ran the arguments alone.
 */
export function snapshotCommands(snapshot: Record<string, unknown>) {
    const entrypoint = wordsOf(snapshot.containerEntrypointJson);
    const args = wordsOf(snapshot.containerArgs);
    // The arguments ran alone, with no command after them: an empty start command keeps that, and the spec it gave.
    if (entrypoint?.length === 0)
        return args?.length
            ? { entrypoint: commandLine(args), startCommand: "" }
            : { entrypoint: null, startCommand: null };
    // Kept as typed, since a word may end in an escaped space; only a blank one ran no command.
    const typed =
        typeof snapshot.containerCommand === "string" && /\S/.test(snapshot.containerCommand)
            ? snapshot.containerCommand
            : null;
    return {
        entrypoint: entrypoint ? commandLine(entrypoint) : typed,
        // An empty list still replaced the image's command with none.
        startCommand: args ? commandLine(args) : null,
    };
}
