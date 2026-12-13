import { IconDownload, IconLogin2, IconTerminal2 } from "@tabler/icons-react";
import { cliSetupCommands } from "@/shared/utils/cli-install.utils";
import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import { CopyButton } from "@/web/components/custom/copy-button";
import { LearnMore } from "@/web/components/custom/learn-more";
import PageHeader, { PageShell } from "@/web/components/custom/page-header";
import { SettingsSections } from "@/web/components/custom/settings-sections";
import { Link } from "@/web/components/ui/link";
import { ListRow, ListRowGroup } from "@/web/components/ui/list-row";
import { MAIN_CLI_COMMANDS } from "./cli-commands";

/** How to install the `fastploy` CLI from this Fastploy, log in, and the commands to start with. */
export default function CliPage() {
    const { install, login } = cliSetupCommands(window.location.origin);
    return (
        <PageShell>
            <PageHeader title="CLI" />
            <BreadcrumbSetter items={[{ name: "Settings", url: "/settings" }, { name: "CLI" }]} />
            <SettingsSections
                filterable={false}
                sections={[
                    {
                        id: "install",
                        title: "Install",
                        icon: <IconDownload />,
                        description: (
                            <>
                                Needs Node.js 22.12 or later. <LearnMore href="/docs/cli" />
                            </>
                        ),
                        content: <CommandBlock command={install} label="install command" />,
                    },
                    {
                        id: "log-in",
                        title: "Log in",
                        icon: <IconLogin2 />,
                        description: (
                            <>
                                Your browser opens to approve this computer. Its key shows in{" "}
                                <Link
                                    href="/settings/api-keys"
                                    className="text-foreground underline underline-offset-2"
                                >
                                    API keys
                                </Link>
                                .
                            </>
                        ),
                        content: <CommandBlock command={login} label="login command" />,
                    },
                    {
                        id: "commands",
                        title: "Commands",
                        icon: <IconTerminal2 />,
                        description: (
                            <>
                                Run them in a repository's folder.{" "}
                                <LearnMore href="/docs/cli-reference">All commands</LearnMore>
                            </>
                        ),
                        content: <MainCommands />,
                    },
                ]}
            />
        </PageShell>
    );
}

function CommandBlock({ command, label }: { command: string; label: string }) {
    return (
        <div className="flex items-start gap-2 rounded-lg border bg-console p-3">
            <pre className="min-w-0 flex-1 whitespace-pre-wrap break-all font-mono text-xs leading-relaxed text-card-foreground">
                <code>{command}</code>
            </pre>
            <CopyButton value={command} label={label} className="-my-1" />
        </div>
    );
}

function MainCommands() {
    return (
        <ListRowGroup>
            {MAIN_CLI_COMMANDS.map(({ command, example, does }) => (
                <ListRow key={command} className="flex-col items-start gap-1">
                    <code className="font-mono text-xs text-foreground">{example}</code>
                    <span className="text-copy-13 text-muted-foreground">{does}</span>
                </ListRow>
            ))}
        </ListRowGroup>
    );
}
