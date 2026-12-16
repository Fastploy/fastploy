import { toast } from "sonner";
import type { DomainRow } from "@/shared/contracts/app/domains";
import { domainContracts } from "@/shared/contracts/app/domains";
import { useApiMutation } from "@/web/lib/api/use-api";
import { useConfirmDialog } from "@/web/lib/states/zustand.states";

/** Check DNS: reads the domain's records now, and says whether it is verified or what is still missing. */
export function useCheckDns(domain: Pick<DomainRow, "id">) {
    const verify = useApiMutation(domainContracts.verifyDomain, {
        onSuccess: (result) => {
            if (result.status === "VERIFIED") toast.success(`${result.name} verified`);
            else toast.info(result.statusMessage ?? "Certificate record not found yet");
        },
    });
    return { checking: verify.isPending, check: () => verify.mutate({ params: { domainId: domain.id } }) };
}

/** Delete domain, only after a destructive confirmation that says what happens to its records. */
export function useDeleteDomain(domain: Pick<DomainRow, "id" | "name" | "cloudflare">) {
    const openConfirmDialog = useConfirmDialog((state) => state.openConfirmDialog);
    const remove = useApiMutation(domainContracts.removeDomain, { onSuccess: () => toast.success("Domain deleted") });
    return async () => {
        const confirmed = await openConfirmDialog({
            title: `Delete ${domain.name}?`,
            description: domain.cloudflare
                ? "Fastploy stops serving and renewing HTTPS for it, and removes its records in Cloudflare."
                : "Fastploy stops serving and renewing HTTPS for it. Remove its DNS records at your provider.",
            okButton: "Delete domain",
            destructive: true,
        });
        if (confirmed) remove.mutate({ params: { domainId: domain.id } });
    };
}
