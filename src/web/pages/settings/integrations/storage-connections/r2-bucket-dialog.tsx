import { IconArrowUpRight as ExternalIcon } from "@tabler/icons-react";
import { useId, useState } from "react";
import { toast } from "sonner";
import { appContracts } from "@/shared/contracts/app";
import { type R2StorageConnectionModel, r2BucketNameZodModel } from "@/shared/model/cloudflare.model";
import { CatchUtils } from "@/shared/utils/catch.utils";
import { ChoiceSelect } from "@/web/components/custom/choice-select";
import { CloudflareLogo } from "@/web/components/custom/cloudflare-logo";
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
import { Input } from "@/web/components/ui/input";
import { Label } from "@/web/components/ui/label";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiMutation } from "@/web/lib/api/use-api";
import { useOpenState } from "@/web/lib/hooks/use-open-state";

type Account = { id: string; name: string };

const steps = {
    bucket: {
        title: "Create an R2 bucket",
        description: "For Backups, in your Cloudflare account.",
    },
    key: {
        title: "Create an access key",
        description: "Only you can create R2 keys in Cloudflare. Fastploy does the rest.",
    },
};

/**
 * Creates an R2 bucket for Backups through the Cloudflare connection, then turns the key the user creates
 * for it in Cloudflare into a Storage Connection. Cloudflare only lets people create R2 keys themselves.
 */
export function R2BucketDialog({
    accounts,
    suggestedBucket,
    children,
    ...props
}: {
    accounts: Account[];
    suggestedBucket: string;
    /** The button that opens it; omit it and control `open` to open it from a menu. */
    children?: React.ReactNode;
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
}) {
    const [open, setOpen] = useOpenState(props.open, props.onOpenChange);
    const [accountId, setAccountId] = useState(accounts[0]?.id ?? "");
    // The suggestion stands until the person types a name of their own.
    const [typedBucketName, setBucketName] = useState<string>();
    const bucketName = typedBucketName ?? suggestedBucket;
    const [step, setStep] = useState<keyof typeof steps>("bucket");
    const [name, setName] = useState("");
    const [token, setToken] = useState("");
    const request = useR2Requests();

    const toggle = (next: boolean) => {
        setOpen(next);
        if (next) return;
        setStep("bucket");
        setBucketName(undefined);
        setToken("");
        request.setError(undefined);
    };
    const createBucket = () => {
        const parsed = r2BucketNameZodModel.safeParse(bucketName);
        if (!parsed.success) return request.setError(parsed.error.issues[0]?.message);
        request.createBucket({ accountId, bucketName: parsed.data }, () => {
            setName(`R2 ${parsed.data}`);
            setStep("key");
        });
    };
    const save = () =>
        request.saveConnection({ accountId, bucketName, name, token }, () => {
            toast.success("Storage Connection added");
            toggle(false);
        });

    return (
        <Dialog open={open} onOpenChange={toggle}>
            {children && <DialogTrigger asChild>{children}</DialogTrigger>}
            <DialogContent size="sm">
                <DialogHeader leading={<CloudflareLogo alt="" className="h-auto w-6" />}>
                    <DialogTitle>{steps[step].title}</DialogTitle>
                    <DialogDescription>{steps[step].description}</DialogDescription>
                </DialogHeader>
                <DialogBody className="space-y-4">
                    {step === "bucket" ? (
                        <BucketFields
                            accounts={accounts}
                            accountId={accountId}
                            onAccount={setAccountId}
                            bucketName={bucketName}
                            onBucketName={setBucketName}
                        />
                    ) : (
                        <KeyFields
                            accountId={accountId}
                            bucketName={bucketName}
                            name={name}
                            onName={setName}
                            token={token}
                            onToken={setToken}
                        />
                    )}
                    {request.error && <p className="text-copy-13 text-danger">{request.error}</p>}
                </DialogBody>
                <DialogFooter>
                    <Button variant="outline" onClick={() => toggle(false)}>
                        Cancel
                    </Button>
                    <StepAction
                        step={step}
                        pending={request.pending}
                        ready={
                            step === "bucket" ? Boolean(accountId) : token.trim().length >= 20 && Boolean(name.trim())
                        }
                        onClick={step === "bucket" ? createBucket : save}
                    />
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
}

const actionLabels = {
    bucket: { idle: "Create bucket", pending: "Creating…" },
    key: { idle: "Add Storage Connection", pending: "Checking…" },
};

function StepAction(props: { step: keyof typeof steps; pending: boolean; ready: boolean; onClick: () => void }) {
    const label = actionLabels[props.step];
    return (
        <Button onClick={props.onClick} disabled={props.pending || !props.ready}>
            {props.pending ? label.pending : label.idle}
        </Button>
    );
}

/** Creating the bucket, then saving its connection, through the API: one at a time, with why the last one failed. */
function useR2Requests() {
    const [error, setError] = useState<string>();
    const [pending, setPending] = useState(false);
    const { mutateAsync: createR2Bucket } = useApiMutation(appContracts.createR2Bucket, { problems: "caller" });
    const { mutateAsync: saveR2StorageConnection } = useApiMutation(appContracts.saveR2StorageConnection, {
        problems: "caller",
    });
    const run = (request: () => Promise<unknown>, onSuccess: () => void) => {
        setPending(true);
        setError(undefined);
        CatchUtils.detach(
            request()
                .then(onSuccess, (failure: unknown) => setError(presentFailure(failure).summary))
                .finally(() => setPending(false)),
            "R2 bucket dialog",
        );
    };
    const createBucket = (body: { accountId: string; bucketName: string }, onSuccess: () => void) =>
        run(() => createR2Bucket({ body }), onSuccess);
    const saveConnection = (body: R2StorageConnectionModel, onSuccess: () => void) =>
        run(() => saveR2StorageConnection({ body }), onSuccess);
    return { error, setError, pending, createBucket, saveConnection };
}

function BucketFields(props: {
    accounts: Account[];
    accountId: string;
    onAccount: (id: string) => void;
    bucketName: string;
    onBucketName: (name: string) => void;
}) {
    const ids = { account: useId(), bucket: useId() };
    return (
        <>
            {props.accounts.length > 1 && (
                <div className="flex flex-col gap-3">
                    <Label htmlFor={ids.account}>Cloudflare account</Label>
                    <ChoiceSelect
                        value={props.accountId}
                        onValueChange={props.onAccount}
                        options={props.accounts.map(({ id, name }) => ({ value: id, label: name }))}
                        triggerProps={{ id: ids.account }}
                    />
                </div>
            )}
            <div className="flex flex-col gap-3">
                <Label htmlFor={ids.bucket}>Bucket name</Label>
                <Input
                    id={ids.bucket}
                    className="font-mono"
                    value={props.bucketName}
                    onChange={(event) => props.onBucketName(event.target.value)}
                />
                <p className="text-copy-13 text-muted-foreground">An existing bucket with this name is reused.</p>
            </div>
        </>
    );
}

function KeyFields(props: {
    accountId: string;
    bucketName: string;
    name: string;
    onName: (name: string) => void;
    token: string;
    onToken: (token: string) => void;
}) {
    const ids = { name: useId(), token: useId() };
    return (
        <>
            <ol className="list-decimal space-y-2 pl-6 text-copy-14">
                <li>
                    <a
                        href={`https://dash.cloudflare.com/${props.accountId}/r2/api-tokens`}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 underline"
                    >
                        Open R2 API tokens in Cloudflare
                        <ExternalIcon className="size-3.5" aria-hidden />
                    </a>
                </li>
                <li>
                    Create an Account API token with <strong>Object Read & Write</strong>, applied to{" "}
                    <span className="font-mono">{props.bucketName}</span> only.
                </li>
                <li>Paste its Token value below.</li>
            </ol>
            <div className="flex flex-col gap-3">
                <Label htmlFor={ids.token}>Token value</Label>
                <Input
                    id={ids.token}
                    type="password"
                    autoComplete="off"
                    value={props.token}
                    onChange={(event) => props.onToken(event.target.value)}
                />
            </div>
            <div className="flex flex-col gap-3">
                <Label htmlFor={ids.name}>Name in Fastploy</Label>
                <Input id={ids.name} value={props.name} onChange={(event) => props.onName(event.target.value)} />
            </div>
        </>
    );
}
