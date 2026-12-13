/** The commands people reach for first, in the order a repository meets them; `docs/cli.md` lists every one. */
export const MAIN_CLI_COMMANDS = [
    {
        command: "doctor",
        example: "fastploy doctor",
        does: "Checks the CLI, the login and the link, and names each fix",
    },
    {
        command: "link",
        example: 'fastploy link --project "My project" --environment Production',
        does: "Links this folder to a Project's Environment",
    },
    { command: "deploy", example: "fastploy deploy", does: "Deploys fastploy.yaml and follows the deployment" },
    {
        command: "status",
        example: "fastploy status",
        does: "Shows the services, their addresses and the latest deployment",
    },
    { command: "logs", example: "fastploy logs web --follow", does: "Prints a service's recent logs, or follows them" },
    {
        command: "rollback",
        example: "fastploy rollback web",
        does: "Rolls a service back to its Deployment before the latest",
    },
    { command: "env list", example: "fastploy env list", does: "Lists variable names; values are never shown" },
    {
        command: "db connect",
        example: "fastploy db connect db -- psql",
        does: "Opens a Database tunnel from this computer",
    },
] as const;
