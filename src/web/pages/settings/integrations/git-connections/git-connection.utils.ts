import type { UseFormReturn } from "react-hook-form";
import type { GitConnectionEditModel } from "@/shared/model/git-connection-edit.model";

type Provider = GitConnectionEditModel["provider"];
const PROVIDER_HOSTS: Record<Provider, string> = { GITHUB: "github.com", GITLAB: "gitlab.com", GENERIC: "" };

/** Another provider brings its host, unless the person typed their own, such as a self-hosted GitLab. */
export function switchHost(
    form: Pick<UseFormReturn<GitConnectionEditModel>, "getValues" | "setValue">,
    from: Provider,
    to: Provider,
) {
    const host = form.getValues("host").trim();
    if (!host || host === PROVIDER_HOSTS[from]) form.setValue("host", PROVIDER_HOSTS[to]);
}
