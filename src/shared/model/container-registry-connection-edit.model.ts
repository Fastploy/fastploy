import * as z from "zod";

export const containerRegistryConnectionEditZodModel = z.object({
    id: z.string().optional(),
    name: z.string().trim().min(1),
    provider: z.enum(["DOCKER_HUB", "GHCR", "GITLAB", "GENERIC"]),
    registryHost: z.string().trim().min(1),
    username: z.string().trim().nullish(),
    password: z.string().trim().nullish(),
});

export type ContainerRegistryConnectionEditModel = z.infer<typeof containerRegistryConnectionEditZodModel>;

/** Why a registry refused an image or did not answer; `unreachable` also covers registries on private networks. */
export type RegistryProblem = "unauthorized" | "forbidden" | "not_found" | "unreachable";

/** What picking an image shows: the Registry connection that pulls it, the TCP ports it exposes, or why it cannot be pulled. */
export type ImageInspectionModel = {
    connection: { id: string; name: string } | null;
    ports: number[];
    problem: RegistryProblem | null;
    message: string | null;
};

export type RegistryConnectionChoice = {
    id: string;
    name: string;
    provider: string;
    registryHost: string;
    createdAt: Date;
};
