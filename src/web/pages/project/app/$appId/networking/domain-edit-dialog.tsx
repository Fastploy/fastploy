import { zodResolver } from "@hookform/resolvers/zod";
import { useId, useState } from "react";
import { type UseFormReturn, useForm } from "react-hook-form";
import { toast } from "sonner";
import type { z } from "zod";
import type { OutputOf } from "@/shared/api/client";
import { domainContracts } from "@/shared/contracts/app/domains";
import { type AppDomainEditModel, appDomainEditZodModel } from "@/shared/model/app-domain.model";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import { ActionForm } from "@/web/components/custom/action-form";
import { DialogFormFooter } from "@/web/components/custom/dialog-form-footer";
import { ErrorBlock } from "@/web/components/custom/error-block";
import { InputFormField } from "@/web/components/custom/input-form-field";
import { NumberFormField } from "@/web/components/custom/number-form-field";
import SelectFormField from "@/web/components/custom/select-form-field";
import { Button } from "@/web/components/ui/button";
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
import { FormControl, FormField, FormItem, FormLabel, FormMessage } from "@/web/components/ui/form";
import { Input } from "@/web/components/ui/input";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiQuery } from "@/web/lib/api/use-api";
import { useApiForm } from "@/web/lib/api/use-api-form";
import { useFileGuardedMutation } from "../managed-by-file";
import { domainOf, hostnameSuggestions } from "./domain-edit.utils";
import { DomainSetup, SETUP_PARAM } from "./domain-setup";

type AppDomain = AppExtendedModel["domains"][number];
type DomainForm = UseFormReturn<z.input<typeof appDomainEditZodModel>, unknown, AppDomainEditModel>;
type AppDomainOptions = OutputOf<typeof domainContracts.getAppDomainOptions>;

/**
 * Add custom domain: one hostname field that suggests names below the Organization's domains and takes any other. A
 * hostname whose domain is not added yet adds it in the same step; the dialog then shows the records it needs and its
 * status until it is live. Editing keeps the hostname and shows the same setup while the domain is not live.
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
    // Back from connecting Cloudflare, Add custom domain opens again on the domain it was setting up.
    const [returnedTo] = useState(() => (appDomain ? undefined : returnedSetup()));
    const [isOpen, setIsOpen] = useState(Boolean(returnedTo));
    const [addedId, setAddedId] = useState(returnedTo);
    const options = useApiQuery(domainContracts.getAppDomainOptions, { params: { appId } }, { enabled: isOpen });
    const openChange = (open: boolean) => {
        setIsOpen(open);
        if (open) return;
        setAddedId(undefined);
        forgetReturnedSetup();
    };
    const close = () => openChange(false);
    return (
        <Dialog open={isOpen} onOpenChange={openChange}>
            <DialogTrigger asChild>{children}</DialogTrigger>
            <DialogContent size="md">
                <DialogHeader>
                    <DialogTitle>{appDomain ? "Edit domain" : "Add custom domain"}</DialogTitle>
                    <DialogDescription>HTTPS is automatic.</DialogDescription>
                </DialogHeader>
                {addedId ? (
                    <>
                        <DialogBody>
                            <DomainSetup appId={appId} appDomainId={addedId} />
                        </DialogBody>
                        <DialogFooter>
                            <Button onClick={close}>Done</Button>
                        </DialogFooter>
                    </>
                ) : options.data ? (
                    <DomainEditForm
                        appId={appId}
                        appDomain={appDomain}
                        ports={ports}
                        options={options.data}
                        onAdded={setAddedId}
                        onDone={close}
                    />
                ) : (
                    <DialogBody>
                        {options.error ? (
                            <ErrorBlock presentation={presentFailure(options.error)} onRetry={options.refetch} />
                        ) : (
                            <p role="status" className="text-copy-13 text-muted-foreground">
                                Loading your domains…
                            </p>
                        )}
                    </DialogBody>
                )}
            </DialogContent>
        </Dialog>
    );
}

function returnedSetup(): string | undefined {
    return new URLSearchParams(window.location.search).get(SETUP_PARAM) ?? undefined;
}

function forgetReturnedSetup() {
    const url = new URL(window.location.href);
    if (!url.searchParams.has(SETUP_PARAM)) return;
    url.searchParams.delete(SETUP_PARAM);
    window.history.replaceState(window.history.state, "", url);
}

function DomainEditForm({
    appId,
    appDomain,
    ports,
    options,
    onAdded,
    onDone,
}: {
    appId: string;
    appDomain?: AppDomain;
    ports: number[];
    options: AppDomainOptions;
    onAdded: (appDomainId: string) => void;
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
        onSuccess: ({ appDomainId }) => {
            if (appDomain) {
                toast.success("Domain saved");
                onDone();
            } else {
                toast.success("Domain added");
                onAdded(appDomainId);
            }
        },
    });
    const mutation = {
        mutateAsync: (values: AppDomainEditModel) => guarded(["domains"], () => save.mutateAsync(values)),
    };
    // A custom domain on its way shows what it still needs above what can be changed.
    const settingUp = appDomain?.domainId && appDomain.status !== "ACTIVE";

    return (
        <ActionForm form={form} mutation={mutation} className="contents">
            <DialogBody className="space-y-4">
                {settingUp && <DomainSetup appId={appId} appDomainId={appDomain.id} />}
                <HostnameField form={form} options={options} editing={Boolean(appDomain)} />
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
            </DialogBody>
            <DialogFormFooter onCancel={onDone} submitLabel={appDomain ? "Save" : "Add custom domain"} />
        </ActionForm>
    );
}

/** One field for the hostname: it suggests names below the verified domains and takes any other. */
function HostnameField({ form, options, editing }: { form: DomainForm; options: AppDomainOptions; editing: boolean }) {
    const listId = useId();
    const hostname = form.watch("hostname") ?? "";
    const suggestions = editing ? [] : hostnameSuggestions(hostname, options.domains);
    return (
        <FormField
            control={form.control}
            name="hostname"
            render={({ field }) => (
                <FormItem>
                    <FormLabel>Domain</FormLabel>
                    <FormControl>
                        <Input
                            {...field}
                            readOnly={editing}
                            list={listId}
                            placeholder="www.example.com"
                            autoComplete="off"
                            spellCheck={false}
                            className="font-mono"
                        />
                    </FormControl>
                    <datalist id={listId}>
                        {suggestions.map((suggestion) => (
                            <option key={suggestion} value={suggestion} />
                        ))}
                    </datalist>
                    <FormMessage />
                    {!editing && <HostnameHint hostname={hostname.trim().toLowerCase()} domains={options.domains} />}
                </FormItem>
            )}
        />
    );
}

/** Which of the Organization's domains the hostname is below, or that adding it adds its domain too. */
function HostnameHint({ hostname, domains }: { hostname: string; domains: AppDomainOptions["domains"] }) {
    if (!hostname.includes(".")) return null;
    const domain = domainOf(hostname, domains);
    if (!domain) return <p className="text-copy-13 text-muted-foreground">Its domain is added to your Domains too.</p>;
    return (
        <p className="text-copy-13 text-muted-foreground">
            On {domain.name}
            {domain.status === "VERIFIED" ? "." : ", which waits for its certificate record."}
        </p>
    );
}

function domainDefaults(
    options: AppDomainOptions,
    appDomain: AppDomain | undefined,
    ports: number[],
): z.input<typeof appDomainEditZodModel> {
    if (appDomain) return { hostname: appDomain.hostname, pathPrefix: appDomain.pathPrefix, port: appDomain.port };
    // A new custom domain starts as the App's name below the first verified domain, when there is one.
    const verified = options.domains.find(({ status }) => status === "VERIFIED");
    return {
        hostname: verified ? `${options.appSubdomain}.${verified.name}` : "",
        pathPrefix: "/",
        port: ports[0] ?? 80,
    };
}
