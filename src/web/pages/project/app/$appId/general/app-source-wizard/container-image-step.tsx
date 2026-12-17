import type { ContainerRegistryConnection } from "@prisma/client";
import {
    IconLockFilled as LockKeyhole,
    IconPackageFilled as Package,
    IconUserFilled as User,
} from "@tabler/icons-react";
import { type ComponentProps, useId } from "react";
import type { AppSourceInfoInputModel } from "@/shared/model/app-source-info.model";
import { findRegistryConnectionForImage } from "@/shared/utils/registry-host.utils";
import { ChoiceSelect } from "@/web/components/custom/choice-select";
import { Label } from "@/web/components/ui/label";
import { Link } from "@/web/components/ui/link";
import { ImagePullNote } from "@/web/pages/settings/integrations/registries/image-pull-note";
import {
    useImageInspection,
    useImageTags,
    useRegistryRepositories,
} from "@/web/pages/settings/integrations/registries/use-image-picker";
import { registryChoice } from "./app-source-wizard.utils";
import { IconInput, SecretInput } from "./source-wizard-fields";
import type { SourceFormPatch } from "./types";

type Connection = Pick<ContainerRegistryConnection, "id" | "name" | "registryHost" | "createdAt">;

/** Image names to suggest: a connection's repositories, then a picked repository's tags. */
function useSuggestions(image: string, browsed: Connection | undefined, explicitId: string | null) {
    const repositories = useRegistryRepositories(browsed?.id);
    const repository = repositories.value?.includes(image.trim()) ? image.trim() : undefined;
    const tags = useImageTags(repository, explicitId);
    if (repository) return (tags.value ?? []).map((tag) => `${repository}:${tag}`);
    return repositories.value ?? [];
}

/** The best match pulls the image; without any connection, nothing does. */
function autoLabel(connections: Connection[], match: Connection | undefined) {
    if (match) return `Best match: ${match.name}`;
    return connections.length ? "Best match" : "No credentials";
}

export function ContainerImageStep({
    formData,
    connections,
    showCredentials,
    showPassword,
    setShowPassword,
    asksPassword,
    onChange,
}: {
    formData: AppSourceInfoInputModel;
    connections: Connection[];
    showCredentials: boolean;
    showPassword: boolean;
    setShowPassword: (show: boolean) => void;
    /** The username is for another registry than the saved password. */
    asksPassword?: boolean;
    onChange: (patch: SourceFormPatch) => void;
}) {
    const listId = useId();
    const image = formData.containerImageSource ?? "";
    const choice = registryChoice(formData);
    const explicit = connections.find(({ id }) => id === choice);
    const match = findRegistryConnectionForImage(connections, image);
    const suggestions = useSuggestions(image, explicit ?? match, explicit?.id ?? null);
    const inspection = useImageInspection(choice === "manual" ? "" : image, explicit?.id ?? null);
    const choose = (value: string) =>
        onChange({
            containerRegistryConnectionId: value === "manual" ? null : value === "auto" ? "" : value,
            containerRegistryUsername: "",
            containerRegistryPassword: "",
        });

    return (
        <div className="space-y-4">
            <div className="flex flex-col gap-3">
                <Label>Container Registry</Label>
                <ChoiceSelect
                    value={choice}
                    onValueChange={choose}
                    options={[
                        { value: "auto", label: autoLabel(connections, match) },
                        ...connections.map(({ id, name }) => ({ value: id, label: name })),
                        { value: "manual", label: "Enter credentials for this App" },
                    ]}
                />
            </div>
            <IconInput
                icon={Package}
                label="Image name"
                placeholder="ghcr.io/user/imagename:latest"
                list={listId}
                value={image}
                onChange={(event) => onChange({ containerImageSource: event.target.value })}
            />
            <datalist id={listId}>
                {suggestions.map((suggestion) => (
                    <option key={suggestion} value={suggestion} />
                ))}
            </datalist>
            <ImagePullNote inspection={inspection} />
            {connections.length === 0 && (
                <p className="text-sm text-muted-foreground">
                    No registry connected.{" "}
                    <Link href="/settings/integrations" className="underline underline-offset-4">
                        Connect one under Integrations
                    </Link>{" "}
                    to pick images and pull private ones.
                </p>
            )}
            {showCredentials && choice === "manual" && (
                <AppCredentials
                    formData={formData}
                    showPassword={showPassword}
                    setShowPassword={setShowPassword}
                    asksPassword={asksPassword}
                    onChange={onChange}
                />
            )}
        </div>
    );
}

/** The username and password entered for this App alone. */
function AppCredentials({
    formData,
    showPassword,
    setShowPassword,
    asksPassword,
    onChange,
}: Pick<
    ComponentProps<typeof ContainerImageStep>,
    "formData" | "showPassword" | "setShowPassword" | "asksPassword" | "onChange"
>) {
    return (
        <div className="grid gap-4 md:grid-cols-2">
            <IconInput
                icon={User}
                label="Registry username"
                value={formData.containerRegistryUsername ?? ""}
                onChange={(event) => onChange({ containerRegistryUsername: event.target.value })}
            />
            <SecretInput
                icon={LockKeyhole}
                label="Registry password"
                value={formData.containerRegistryPassword ?? ""}
                visible={showPassword}
                onVisibleChange={setShowPassword}
                onChange={(value) => onChange({ containerRegistryPassword: value })}
                note={asksPassword && "Enter one for this registry, or clear the username."}
            />
        </div>
    );
}
