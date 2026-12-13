/** The Fastploy the CLI and its install script talk to unless `--url` or FASTPLOY_URL names another. */
export const DEFAULT_ORIGIN = "https://app.fastploy.com";

/**
 * The commands that install the CLI from the Fastploy at `origin` and log in to it. The install script and the CLI
 * default to Fastploy's own address, so any other Fastploy is named to both.
 */
export function cliSetupCommands(origin: string) {
    const elsewhere = origin !== DEFAULT_ORIGIN;
    return {
        install: `curl -fsSL ${origin}/cli/install.sh | ${elsewhere ? `FASTPLOY_URL=${origin} ` : ""}sh`,
        login: elsewhere ? `fastploy login --url ${origin}` : "fastploy login",
    };
}
