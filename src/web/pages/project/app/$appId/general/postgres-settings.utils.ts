import { getPostgresAppTemplate } from "@/shared/templates/databases/postgres.template";
import { commandWords, isCommandLine } from "@/shared/utils/command-words.utils";

/** The `-c name=value` settings of a PostgreSQL start command, or none when it holds anything else. */
function settingsOf(command: string): Map<string, string> | undefined {
    if (!isCommandLine(command)) return undefined;
    const words = commandWords(command);
    const settings = new Map<string, string>();
    for (let index = 0; index < words.length; index += 2) {
        const [name, ...value] = (words[index + 1] ?? "").split("=");
        if (words[index] !== "-c" || !name || value.length === 0) return undefined;
        settings.set(name, value.join("="));
    }
    return settings;
}

const offered = settingsOf(getPostgresAppTemplate().appModel.startCommand ?? "") ?? new Map<string, string>();
const word = (text: string) => (/^[\w./=,:@%+-]+$/.test(text) ? text : `'${text.replaceAll("'", `'\\''`)}'`);

/**
 * The start command with the settings a new PostgreSQL database gets, and every other one as it is; undefined when it
 * has them all. A database without Fastploy's access file was not made from its template, so it is offered nothing.
 */
export function newPostgresCommand(command: string): string | undefined {
    const settings = settingsOf(command);
    if (settings?.get("hba_file") !== offered.get("hba_file")) return undefined;
    if ([...offered].every(([name, value]) => settings?.get(name) === value)) return undefined;
    return [...new Map([...(settings ?? []), ...offered])]
        .map(([name, value]) => `-c ${word(`${name}=${value}`)}`)
        .join(" ");
}
