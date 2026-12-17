import { IconBook2Filled, IconKeyFilled } from "@tabler/icons-react";
import { cliSetupCommands } from "@/shared/utils/cli-install.utils";
import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import { CopyButton } from "@/web/components/custom/copy-button";
import { LearnMore } from "@/web/components/custom/learn-more";
import { Button } from "@/web/components/ui/button";
import { Link } from "@/web/components/ui/link";
import { SetHead, SetSection } from "../settings-parts";
import { MAIN_CLI_COMMANDS } from "./cli-commands";

/** How to install the `fastploy` CLI from this Fastploy, log in, and the commands to start with. */
export default function CliPage() {
    const { install, login } = cliSetupCommands(window.location.origin);
    return (
        <>
            <BreadcrumbSetter items={[{ name: "Settings", url: "/settings" }, { name: "CLI" }]} />
            <SetHead
                title="CLI"
                sub={
                    <>
                        Deploy, read logs and roll back from your terminal or CI, with{" "}
                        <span className="font-mono">fastploy.yaml</span>.
                    </>
                }
                actions={
                    <Button asChild variant="outline">
                        <Link href="/docs/cli-reference">
                            <IconBook2Filled aria-hidden />
                            CLI reference
                        </Link>
                    </Button>
                }
            />
            <SetSection
                id="install"
                title="Install"
                description={
                    <>
                        Needs Node.js 22.12 or later. <LearnMore href="/docs/cli" />
                    </>
                }
            >
                <CommandField command={install} label="install command" />
            </SetSection>
            <SetSection
                id="log-in"
                title="Log in"
                description={
                    <>
                        Your browser opens to approve this computer. Its key shows in{" "}
                        <Link href="/settings/account#api-keys" className="link-line">
                            API keys
                        </Link>
                        .
                    </>
                }
            >
                <CommandField command={login} label="login command" />
                <div>
                    <Button asChild size="sm" variant="ghost">
                        <Link href="/settings/account#api-keys">Manage API keys</Link>
                    </Button>
                </div>
            </SetSection>
            <SetSection
                id="commands"
                title="Commands"
                description={
                    <>
                        Run them in a repository's folder.{" "}
                        <LearnMore href="/docs/cli-reference">All commands</LearnMore>
                    </>
                }
                wide
            >
                <div className="list-group st-cmd-list">
                    {MAIN_CLI_COMMANDS.map(({ command, example, does }) => (
                        <div key={command} className="st-cmd-row">
                            <code>{example}</code>
                            <span className="desc">{does}</span>
                            <CopyButton value={example} label={`${command} command`} />
                        </div>
                    ))}
                </div>
            </SetSection>
            <div className="st-agent-note">
                <IconKeyFilled aria-hidden />
                <div className="stack-2 grow">
                    <span>Using Fastploy with a coding agent?</span>
                    <span>
                        Agents run <span className="font-mono">fastploy env request</span> to hand you a one-time
                        browser link for API keys and passwords, so secrets never enter the chat.{" "}
                        <LearnMore href="/docs/cli-reference#fastploy-env-request" />
                    </span>
                </div>
            </div>
        </>
    );
}

/** A command on one line, with its copy button. */
function CommandField({ command, label }: { command: string; label: string }) {
    return (
        <div className="st-code-field">
            <code title={command}>{command}</code>
            <CopyButton value={command} label={label} />
        </div>
    );
}
