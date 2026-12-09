/** The CLI command that opens a local tunnel; a name with spaces is quoted for the shell. */
export function tunnelCommand(appName: string) {
    return `fastploy db connect ${/^[\w.-]+$/.test(appName) ? appName : `"${appName}"`}`;
}
