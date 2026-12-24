import * as z from "zod";
import { commandLine } from "@/shared/utils/command-words.utils";

/** Lists are JSON, as an App's columns once held them. */
type ServiceWords = {
    containerCommand?: string | null;
    containerEntrypointJson?: string | null;
    containerArgs?: string | null;
};

const commandList = z.array(z.string());

/** The words a JSON list holds, or undefined for text that is no list of strings, which no deploy could run. */
function wordsOf(value: string | null | undefined): string[] | undefined {
    if (value == null) return undefined;
    try {
        const parsed = commandList.safeParse(JSON.parse(value));
        return parsed.success ? parsed.data : undefined;
    } catch {
        return undefined;
    }
}

/**
 * The entrypoint and start command that run a Compose or fastploy.yaml service's words, as the migration
 * `20270124090000_app_start_command` maps an App's: a typed command or an entrypoint list runs in place of the image's
 * entrypoint, the arguments in place of its command, and an empty entrypoint list runs the arguments alone.
 */
export function serviceCommands(service: ServiceWords) {
    const entrypoint = wordsOf(service.containerEntrypointJson);
    const args = wordsOf(service.containerArgs);
    // The arguments ran alone, with no command after them: an empty start command keeps that, and the spec it gave.
    if (entrypoint?.length === 0)
        return args?.length
            ? { entrypoint: commandLine(args), startCommand: "" }
            : { entrypoint: null, startCommand: null };
    // Kept as typed, since a word may end in an escaped space; only a blank one ran no command.
    const typed =
        service.containerCommand != null && /\S/.test(service.containerCommand) ? service.containerCommand : null;
    return {
        entrypoint: entrypoint ? commandLine(entrypoint) : typed,
        // An empty list still replaced the image's command with none.
        startCommand: args ? commandLine(args) : null,
    };
}
