import { zodResolver } from "@hookform/resolvers/zod";
import { useState } from "react";
import { type UseFormReturn, useForm } from "react-hook-form";
import { toast } from "sonner";
import type { z } from "zod";
import type { OutputOf } from "@/shared/api/client";
import { domainContracts } from "@/shared/contracts/app/domains";
import { type AppDomainEditModel, appDomainEditZodModel } from "@/shared/model/app-domain.model";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import { describeStatus } from "@/shared/status/registry";
import { ActionForm } from "@/web/components/custom/action-form";
import { ChoiceSelect } from "@/web/components/custom/choice-select";
import { DialogFormFooter } from "@/web/components/custom/dialog-form-footer";
import { InputFormField } from "@/web/components/custom/input-form-field";
import { LearnMore } from "@/web/components/custom/learn-more";
import { NumberFormField } from "@/web/components/custom/number-form-field";
import SelectFormField from "@/web/components/custom/select-form-field";
import {
    Dialog,
    DialogBody,
    DialogContent,
    DialogDescription,
    DialogHeader,
    DialogTitle,
    DialogTrigger,
} from "@/web/components/ui/dialog";
import { FormControl, FormField, FormItem, FormLabel, FormMessage } from "@/web/components/ui/form";
import { Input } from "@/web/components/ui/input";
import { Link } from "@/web/components/ui/link";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiQuery } from "@/web/lib/api/use-api";
import { useApiForm } from "@/web/lib/api/use-api-form";
import { useFileGuardedMutation } from "../managed-by-file";

/** Select value for the platform domain; the form stores it as a null domainId. */
const PLATFORM = "platform";

type AppDomain = AppExtendedModel["domains"][number];
type DomainForm = UseFormReturn<z.input<typeof appDomainEditZodModel>, unknown, AppDomainEditModel>;
type AppDomainOptions = OutputOf<typeof domainContracts.getAppDomainOptions>;

/**
 * Add custom domain: a subdomain plus one of the Organization's Domains. Editing keeps the domain it is on, the
 * Compute's domain for a generated domain.
 */
export default function DomainEditDialog({
    children,
    appId,
    appDomain,
    ports,
}: {
    children: React.ReactNode;
    appId: string;
    appDomain?: AppDomain;
    ports: number[];
}) {
    const [isOpen, setIsOpen] = useState(false);
    const { options, error } = useAppDomainOptions(appId, isOpen);
    return (
        <Dialog open={isOpen} onOpenChange={setIsOpen}>
            <DialogTrigger asChild>{children}</DialogTrigger>
            <DialogContent size="sm">
                <DialogHeader>
                    <DialogTitle>{appDomain ? "Edit domain" : "Add custom domain"}</DialogTitle>
                    <DialogDescription>HTTPS is automatic.</DialogDescription>
                </DialogHeader>
                {/* The form mounts once the domains are known, so its defaults always name a real domain. */}
                {options && !appDomain && options.domains.length === 0 ? (
                    <DialogBody>
                        <p className="text-copy-13 text-muted-foreground">
                            Add your domain on the <DomainsLink /> first. <LearnMore href="/docs/domains" />
                        </p>
                    </DialogBody>
                ) : options ? (
                    <DomainEditForm
                        appId={appId}
                        appDomain={appDomain}
                        ports={ports}
                        options={options}
                        onDone={() => setIsOpen(false)}
                    />
                ) : (
                    <DialogBody>
                        <p role="status" className="text-copy-13 text-muted-foreground">
                            {error ? presentFailure(error).summary : "Loading your domains…"}
                        </p>
                    </DialogBody>
                )}
            </DialogContent>
        </Dialog>
    );
}

function DomainEditForm({
    appId,
    appDomain,
    ports,
    options,
    onDone,
}: {
    appId: string;
    appDomain?: AppDomain;
    ports: number[];
    options: AppDomainOptions;
    onDone: () => void;
}) {
    const form = useForm<z.input<typeof appDomainEditZodModel>, unknown, AppDomainEditModel>({
        resolver: zodResolver(appDomainEditZodModel),
        defaultValues: domainDefaults(options, appDomain, ports),
    });
    const guarded = useFileGuardedMutation(appId);
    const save = useApiForm(domainContracts.saveAppDomain, {
        form,
        input: (values) => ({ params: { appId }, body: { ...values, id: appDomain?.id } }),
        onSuccess: ({ status }) => {
            toast.success("Domain saved", { description: describeStatus("appDomain", status).label });
            onDone();
        },
    });
    const mutation = {
        mutateAsync: (values: AppDomainEditModel) => guarded(["domains"], () => save.mutateAsync(values)),
    };

    return (
        <ActionForm form={form} mutation={mutation} className="contents">
            <DialogBody className="space-y-4">
                <DomainFields form={form} options={options} editing={Boolean(appDomain)} ports={ports} />
            </DialogBody>
            <DialogFormFooter onCancel={onDone} submitLabel={appDomain ? "Save" : "Add custom domain"} />
        </ActionForm>
    );
}

function DomainFields({
    form,
    options,
    editing,
    ports,
}: {
    form: DomainForm;
    options: AppDomainOptions;
    editing: boolean;
    ports: number[];
}) {
    return (
        <>
            <DomainNameField form={form} options={options} editing={editing} />
            <InputFormField
                control={form.control}
                name="pathPrefix"
                label="Path"
                inputProps={{ placeholder: "/" }}
                description="Use / for every path."
            />
            {ports.length > 0 ? (
                <SelectFormField
                    form={form}
                    name="port"
                    label="App port"
                    placeholder="Select a port"
                    values={ports.map((port) => [String(port), String(port)])}
                />
            ) : (
                <NumberFormField
                    control={form.control}
                    name="port"
                    label="App port"
                    min={1}
                    max={65_535}
                    description="The port the App listens on."
                />
            )}
        </>
    );
}

/** [subdomain] [.domain ▾], then the full address the App will answer on. */
function DomainNameField({
    form,
    options,
    editing,
}: {
    form: DomainForm;
    options: AppDomainOptions;
    editing: boolean;
}) {
    const [subdomain, domainId, pathPrefix] = form.watch(["subdomain", "domainId", "pathPrefix"]);
    const domain = options.domains.find(({ id }) => id === domainId);
    const domainName = domain?.name ?? options.builtInDomain;
    const path = pathPrefix && pathPrefix !== "/" ? `/${pathPrefix.replace(/^\/+/, "")}` : "";
    // Only a generated domain, which is only edited, sits on the Compute's domain.
    const choices = [
        ...(domainId === null ? [{ value: PLATFORM, label: `.${options.builtInDomain}` }] : []),
        ...options.domains.map(({ id, name }) => ({ value: id, label: `.${name}` })),
    ];

    const changeDomain = (value: string) => {
        const nextDomainId = value === PLATFORM ? null : value;
        const current = form.getValues("subdomain");
        // Swap the suggested name along with the domain, but keep anything the person typed.
        if (!current || current === options.suggestedSubdomain || current === options.appSubdomain) {
            form.setValue("subdomain", nextDomainId ? options.appSubdomain : options.suggestedSubdomain);
        }
        form.setValue("domainId", nextDomainId);
    };

    return (
        <FormField
            control={form.control}
            name="subdomain"
            render={({ field }) => (
                <FormItem>
                    <FormLabel>Domain</FormLabel>
                    {/* A domain too long to sit beside the name wraps to its own row instead of being cut off. */}
                    <div className="flex flex-wrap items-center gap-2">
                        <FormControl>
                            <Input {...field} readOnly={editing} aria-label="Subdomain" className="min-w-32 flex-1" />
                        </FormControl>
                        <ChoiceSelect
                            value={domainId ?? PLATFORM}
                            onValueChange={changeDomain}
                            disabled={editing}
                            options={choices}
                            triggerProps={{
                                className: "w-auto max-w-full font-mono",
                                "aria-label": "Domain",
                            }}
                        />
                    </div>
                    <FormMessage />
                    <p className="break-all font-mono text-copy-13">
                        https://{subdomain ? `${subdomain}.` : ""}
                        {domainName}
                        {path}
                    </p>
                    <DomainHint domain={domain} subdomain={subdomain} />
                </FormItem>
            )}
        />
    );
}

function DomainHint({ domain, subdomain }: { domain?: AppDomainOptions["domains"][number]; subdomain: string }) {
    if (!domain) return <p className="text-copy-13 text-muted-foreground">No DNS setup needed.</p>;
    if (domain.status === "PENDING") {
        return (
            <p className="text-copy-13 text-warning">
                Finish connecting {domain.name} on the <DomainsLink /> first.
            </p>
        );
    }
    // The wildcard covers one label below the domain; the root and deeper names need records of their own.
    const ownRecords = !subdomain || subdomain.includes(".");
    return (
        <p className="text-copy-13 text-muted-foreground">
            {ownRecords ? (
                <>
                    Needs its own DNS record, listed on the <DomainsLink />.
                </>
            ) : (
                "Live once the domain's DNS records are in place."
            )}{" "}
            <LearnMore href="/docs/domains" />
        </p>
    );
}

function DomainsLink() {
    return (
        <Link href="/domains" className="underline underline-offset-2">
            Domains page
        </Link>
    );
}

function useAppDomainOptions(appId: string, open: boolean) {
    const options = useApiQuery(domainContracts.getAppDomainOptions, { params: { appId } }, { enabled: open });
    return { options: options.data, error: options.error };
}

function domainDefaults(
    options: AppDomainOptions,
    appDomain: AppDomain | undefined,
    ports: number[],
): AppDomainEditModel {
    // A new custom domain starts on the first of the Organization's Domains, with the App's name below it.
    if (!appDomain)
        return {
            subdomain: options.appSubdomain,
            domainId: options.domains[0]?.id ?? null,
            pathPrefix: "/",
            port: ports[0] ?? 80,
        };
    const domainName = appDomain.domainId
        ? options.domains.find(({ id }) => id === appDomain.domainId)?.name
        : options.builtInDomain;
    const subdomain =
        domainName && appDomain.hostname !== domainName ? appDomain.hostname.slice(0, -(domainName.length + 1)) : "";
    return { subdomain, domainId: appDomain.domainId ?? null, pathPrefix: appDomain.pathPrefix, port: appDomain.port };
}
