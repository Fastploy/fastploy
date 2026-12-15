import { zodResolver } from "@hookform/resolvers/zod";
import { IconPlus as Plus } from "@tabler/icons-react";
import { useNavigate } from "@tanstack/react-router";
import { type ReactNode, useState } from "react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import type { z } from "zod";
import { computeContracts } from "@/shared/contracts/app/compute";
import { computeCreateZodModel } from "@/shared/model/compute-management.model";
import { DEFAULT_SERVER_ROLES, type ServerRole, serverRolesDescription } from "@/shared/model/server-info.model";
import { CatchUtils } from "@/shared/utils/catch.utils";
import { ConfirmByName } from "@/web/components/custom/confirm-by-name";
import { CopyButton } from "@/web/components/custom/copy-button";
import { InputFormField } from "@/web/components/custom/input-form-field";
import { Button } from "@/web/components/ui/button";
import { Checkbox } from "@/web/components/ui/checkbox";
import {
    Dialog,
    DialogBody,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
    DialogTrigger,
} from "@/web/components/ui/dialog";
import { Form } from "@/web/components/ui/form";
import { useApiMutation } from "@/web/lib/api/use-api";
import { useSingleFlightCallback } from "@/web/lib/hooks/use-single-flight-callback";
import { InstallProgress } from "./install-progress";
import { ServerRolesSelect } from "./server-roles-select";
import { useServerSetup } from "./use-server-setup";

const emptyCompute = { name: "" } as const;

/**
 * One screen: the name with the requirements folded, then the first Server's install in place. It joins with Apps and
 * Web traffic; high availability follows the number of Servers by itself.
 */
export function ConnectComputeDialog({ children }: { children?: ReactNode }) {
    const navigate = useNavigate();
    const [open, setOpen] = useState(false);
    const server = useServerSetup();
    const createCompute = useApiMutation(computeContracts.createCompute);

    const form = useForm<z.input<typeof computeCreateZodModel>>({
        resolver: zodResolver(computeCreateZodModel),
        defaultValues: emptyCompute,
    });

    const reset = () => {
        setOpen(false);
        server.reset();
        form.reset(emptyCompute);
    };

    const create = useSingleFlightCallback((values: z.input<typeof computeCreateZodModel>) =>
        server.begin(() => createCompute.mutateAsync({ body: values })),
    );

    return (
        <Dialog
            open={open}
            onOpenChange={(nextOpen) => {
                setOpen(nextOpen);
                if (!nextOpen) reset();
            }}
        >
            <DialogTrigger asChild>
                {children ?? (
                    <Button>
                        <Plus /> Add Compute
                    </Button>
                )}
            </DialogTrigger>
            <DialogContent size="lg">
                <DialogHeader>
                    <DialogTitle>Add Compute</DialogTitle>
                    <DialogDescription>
                        {server.setup
                            ? `Run this on the first Server of ${form.getValues("name")}.`
                            : "Connect your first Server."}
                    </DialogDescription>
                </DialogHeader>
                {server.setup ? (
                    <>
                        <DialogBody className="space-y-6">
                            <ServerSetup {...server} />
                        </DialogBody>
                        <DialogFooter>
                            <Button variant="outline" onClick={reset}>
                                Close
                            </Button>
                            {server.installed && (
                                <Button
                                    onClick={() => {
                                        const computeId = server.setup?.computeId;
                                        reset();
                                        CatchUtils.detach(
                                            navigate({ href: `/compute/${computeId}` }),
                                            "open the Compute",
                                        );
                                    }}
                                >
                                    Open Compute
                                </Button>
                            )}
                        </DialogFooter>
                    </>
                ) : (
                    <Form {...form}>
                        <form onSubmit={(event) => void form.handleSubmit(create)(event)} className="contents">
                            <DialogBody className="space-y-6">
                                <InputFormField
                                    control={form.control}
                                    name="name"
                                    label={<>Compute name</>}
                                    inputProps={{ placeholder: "Production", ...{ "data-autofocus": "" } }}
                                />
                                <SetupRequirements />
                            </DialogBody>
                            <DialogFooter>
                                <Button type="button" variant="outline" onClick={reset}>
                                    Cancel
                                </Button>
                                <Button type="submit">Create Compute</Button>
                            </DialogFooter>
                        </form>
                    </Form>
                )}
            </DialogContent>
        </Dialog>
    );
}

/**
 * A dialog that makes a setup code and follows the install that code starts on a Server. With `chooseRoles`, the
 * person picks the Server's roles first, with the ports they need; otherwise the code is made as it opens, for a
 * Server with Apps and Web traffic. `installedAction` joins the footer once that Server is installed.
 */
function ServerSetupDialog({
    computeId,
    title,
    description,
    trigger,
    chooseRoles = false,
    installedAction,
}: {
    computeId: string;
    title: string;
    description: string;
    trigger: ReactNode;
    chooseRoles?: boolean;
    installedAction?: ReactNode;
}) {
    const [open, setOpen] = useState(false);
    const [roles, setRoles] = useState<ServerRole[]>(DEFAULT_SERVER_ROLES);
    const [started, setStarted] = useState(!chooseRoles);
    const server = useServerSetup();
    const createServerSetup = useApiMutation(computeContracts.createServerSetup);
    const generate = useSingleFlightCallback((chosen: ServerRole[]) =>
        server.begin(() => createServerSetup.mutateAsync({ params: { computeId }, body: { roles: chosen } })),
    );
    const start = () => {
        setStarted(true);
        void generate(roles);
    };

    return (
        <Dialog
            open={open}
            onOpenChange={(nextOpen) => {
                setOpen(nextOpen);
                if (nextOpen && !chooseRoles) void generate(DEFAULT_SERVER_ROLES);
                if (nextOpen) return;
                server.reset();
                setStarted(!chooseRoles);
                setRoles(DEFAULT_SERVER_ROLES);
            }}
        >
            <DialogTrigger asChild>{trigger}</DialogTrigger>
            <DialogContent size="lg">
                <DialogHeader>
                    <DialogTitle>{title}</DialogTitle>
                    <DialogDescription>{description}</DialogDescription>
                </DialogHeader>
                <DialogBody className="space-y-6">
                    {chooseRoles && <ServerRolesField roles={roles} onChange={setRoles} locked={started} />}
                    {chooseRoles && <SetupRequirements roles={roles} />}
                    {started && <ServerSetup {...server} />}
                </DialogBody>
                <DialogFooter>
                    <Button variant="outline" onClick={() => setOpen(false)}>
                        Close
                    </Button>
                    {!started && <Button onClick={start}>Show command</Button>}
                    {server.setup && !server.installed && (
                        <Button variant="outline" onClick={() => void generate(roles)}>
                            New setup code
                        </Button>
                    )}
                    {server.installed && installedAction}
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
}

/** The roles the new Server joins with, and what they mean; fixed once its command is shown. */
function ServerRolesField({
    roles,
    onChange,
    locked,
}: {
    roles: ServerRole[];
    onChange: (roles: ServerRole[]) => void;
    locked: boolean;
}) {
    return (
        <div className="space-y-2">
            <label htmlFor="new-server-roles" className="text-label-14 text-foreground">
                Roles
            </label>
            <fieldset disabled={locked} className="contents">
                <ServerRolesSelect id="new-server-roles" value={roles} onChange={onChange} className="w-60" />
            </fieldset>
            <p className="text-copy-13 text-muted-foreground">{serverRolesDescription(roles)}</p>
        </div>
    );
}

/** A Compute whose first Server has not installed yet: opening it makes a new command for that Server. */
export function ResumeComputeConnectionDialog({
    computeId,
    computeName,
    children,
}: {
    computeId: string;
    computeName: string;
    children: ReactNode;
}) {
    const navigate = useNavigate();
    return (
        <ServerSetupDialog
            computeId={computeId}
            title={`Connect ${computeName}`}
            description="Run this on the first Server."
            trigger={children}
            installedAction={
                <Button
                    onClick={() => CatchUtils.detach(navigate({ href: `/compute/${computeId}` }), "open the Compute")}
                >
                    Open Compute
                </Button>
            }
        />
    );
}

/** One more Server for a Compute: opening it makes the command, then it follows that Server's install. */
export function AddServerDialog({
    computeId,
    computeName,
    children,
}: {
    computeId: string;
    computeName: string;
    children?: ReactNode;
}) {
    return (
        <ServerSetupDialog
            computeId={computeId}
            title={`Add Server to ${computeName}`}
            description="Choose what it does, then run the command on the new Server."
            chooseRoles
            trigger={
                children ?? (
                    <Button>
                        <Plus /> Add Server
                    </Button>
                )
            }
        />
    );
}

export function RemoveServerDialog({
    computeId,
    serverName,
    children,
}: {
    computeId: string;
    serverName: string;
    children: ReactNode;
}) {
    const [open, setOpen] = useState(false);
    const [confirmation, setConfirmation] = useState("");
    const [eraseData, setEraseData] = useState(false);

    const removeServer = useApiMutation(computeContracts.removeServer, {
        onSuccess: () => {
            toast.success("Server removal started");
            setOpen(false);
        },
    });
    const remove = () => removeServer.mutate({ params: { computeId }, body: { server: serverName, eraseData } });
    const pending = removeServer.isPending;

    return (
        <Dialog
            open={open}
            onOpenChange={(nextOpen) => {
                setOpen(nextOpen);
                if (!nextOpen) {
                    setConfirmation("");
                    setEraseData(false);
                }
            }}
        >
            <DialogTrigger asChild>{children}</DialogTrigger>
            <DialogContent>
                <DialogHeader>
                    <DialogTitle>Remove {serverName}?</DialogTitle>
                    <DialogDescription>
                        Starts its Apps and Cron jobs on other Servers before they stop here, then uninstalls Fastploy
                        from it. Apps that keep data on it stop while their Volumes are copied.
                    </DialogDescription>
                </DialogHeader>
                <DialogBody className="space-y-6">
                    <label htmlFor={`erase-server-data-${serverName}`} className="flex items-start gap-3 text-copy-14">
                        <Checkbox
                            id={`erase-server-data-${serverName}`}
                            checked={eraseData}
                            onCheckedChange={(checked) => setEraseData(checked === true)}
                            className="mt-1"
                        />
                        <span>Also wipe Replicated volume data from this Server. Local data is always deleted.</span>
                    </label>
                    <ConfirmByName
                        id={`remove-server-${serverName}`}
                        name={serverName}
                        value={confirmation}
                        onChange={setConfirmation}
                    />
                </DialogBody>
                <DialogFooter>
                    <Button variant="outline" onClick={() => setOpen(false)}>
                        Cancel
                    </Button>
                    <Button variant="destructive" disabled={pending || confirmation !== serverName} onClick={remove}>
                        Remove Server
                    </Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
}

/**
 * What a Server needs, folded: what the installer's preflight checks (`agent/internal/preflight`, which is the rule;
 * the disk is loop mode's 20 GiB of Volumes above its reserve, `volumes.Reserve`), and the ports its roles need open,
 * with the network fine print one level down.
 */
function SetupRequirements({ roles = DEFAULT_SERVER_ROLES }: { roles?: readonly ServerRole[] }) {
    return (
        <details className="group rounded-lg border px-3 py-3 text-copy-13">
            <summary className="cursor-pointer text-label-14 text-foreground">Requirements</summary>
            <ul className="mt-2 list-disc space-y-1 pl-6 text-muted-foreground">
                <li>Ubuntu 24.04 or 26.04 on amd64 or arm64, root access</li>
                <li>
                    2 CPUs, 4 GB memory, at least {roles.includes("build") ? "60 GiB free" : "40 GiB free"} on an ext4
                    or XFS root disk, more on a larger disk
                </li>
                <li>No Docker needed; one already installed can stay</li>
                <li>ufw turned off: Fastploy's firewall replaces it</li>
                <li>
                    {roles.includes("ingress")
                        ? "TCP 80 and 443 and UDP 443 free, and open to the internet for web traffic"
                        : "TCP 80 and 443 and UDP 443 free"}
                </li>
                {roles.includes("ingress") && (
                    <li>
                        The Apps' public TCP and UDP ports open to the internet: 10000 to 65535, unless one asks for its
                        own
                    </li>
                )}
                <li>UDP 51820 open between Servers</li>
            </ul>
            <details className="mt-2 pl-6">
                <summary className="cursor-pointer text-muted-foreground hover:text-foreground">
                    Network details
                </summary>
                <ul className="mt-1 list-disc space-y-1 pl-6 text-muted-foreground">
                    <li>Outbound HTTPS and WSS on port 443 to Fastploy</li>
                    <li>Nothing else listening on TCP 5432, 6379, 6543 and 27017, or on port 53 on every address</li>
                    <li>No network of the Server inside 10.42.0.0/16, which its containers use</li>
                </ul>
            </details>
        </details>
    );
}

/** The command for the new Server, then its installer's progress, until the Server is installed. */
function ServerSetup({ setup, steps, serverName, installed }: ReturnType<typeof useServerSetup>) {
    if (!setup) {
        return (
            <p role="status" className="text-copy-13 text-muted-foreground">
                Preparing the command…
            </p>
        );
    }
    return (
        <>
            <CommandPanel command={setup.command} setupCode={setup.setupCode} />
            <InstallProgress steps={steps} />
            {(installed || steps.length === 0) && <InstallState installed={installed} serverName={serverName} />}
        </>
    );
}

/**
 * The command, then the setup code the installer asks for: the code stays off the command, since `ps` shows a command
 * line to every user of the Server.
 */
function CommandPanel({ command, setupCode }: { command: string; setupCode: string }) {
    return (
        <div className="space-y-2">
            <div className="flex items-start gap-2 rounded-lg border bg-console p-3">
                <pre className="min-w-0 flex-1 whitespace-pre-wrap break-all font-mono text-xs leading-relaxed text-card-foreground">
                    <code>{command}</code>
                </pre>
                <CopyButton value={command} label="installer command" className="-my-1" />
            </div>
            <div className="flex items-center gap-2 rounded-lg border p-3">
                <span className="text-copy-13 text-muted-foreground">Setup code</span>
                <code className="min-w-0 flex-1 break-all font-mono text-xs text-foreground">{setupCode}</code>
                <CopyButton value={setupCode} label="setup code" className="-my-1" />
            </div>
            <p className="text-copy-13 text-muted-foreground">
                Paste the setup code when the installer asks for it. It installs one Server within 1 hour.
            </p>
        </div>
    );
}

function InstallState({ installed, serverName }: { installed: boolean; serverName?: string }) {
    return (
        <div role="status" className="flex items-center gap-2 text-copy-14">
            <span
                className={
                    installed
                        ? "size-2 shrink-0 rounded-full bg-success"
                        : "size-2 shrink-0 animate-pulse rounded-full bg-warning"
                }
            />
            <span className={installed ? "text-success" : "text-muted-foreground"}>
                {installed ? `${serverName ?? "The Server"} is installed` : "Waiting for the installer…"}
            </span>
        </div>
    );
}
