const shellWord = (word: string) => (/^[\w.-]+$/.test(word) ? word : `"${word}"`);

/**
 * The CLI command that opens a local tunnel, naming the Environment so it reaches this database from any folder,
 * whichever Environment the folder links. A name with spaces is quoted for the shell.
 */
export function tunnelCommand(appName: string, environmentName: string) {
    return `fastploy db connect ${shellWord(appName)} --environment ${shellWord(environmentName)}`;
}
