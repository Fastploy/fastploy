import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { GenericContainer } from "testcontainers";

/** The PostgreSQL image the runner image takes its tools from (backup-runner/Dockerfile). */
export const POSTGRES_IMAGE =
    "postgres:18.7-trixie@sha256:f5cbc081c25690710f3fc6f4c61a7565382bae01ca0d0f2028a53d7926b85a20";

const APT = "apt-get -o Acquire::Retries=5";

/**
 * A container that may mount Volumes (`mountVolume`): PostgreSQL's image with the program that formats one, which a
 * Server has and no container of Fastploy's needs.
 */
export async function containerWithVolumes(): Promise<GenericContainer> {
    const context = await mkdtemp(path.join(os.tmpdir(), "fastploy-volume-image-"));
    try {
        await writeFile(
            path.join(context, "Dockerfile"),
            `FROM ${POSTGRES_IMAGE}\nRUN ${APT} update -qq && ${APT} install -y -qq --no-install-recommends xfsprogs\n`,
        );
        const name = "fastploy-test/postgres-volumes:18";
        const image = await GenericContainer.fromDockerfile(context).build(name, { deleteOnExit: false });
        return image.withPrivilegedMode();
    } finally {
        await rm(context, { recursive: true, force: true });
    }
}

/**
 * The commands that make a Volume of exactly this size as the Agent makes one (agent/internal/volumes/image/copy.go)
 * and mount it. The host gives any free loop device, also one it made after the container started, which has no node
 * in the container.
 */
export const mountVolume = (sizeBytes: number, target: string) =>
    [
        `rm -f /volume.img && truncate -s ${sizeBytes} /volume.img`,
        "mkfs.xfs -q -K -m reflink=1 -s size=4096 /volume.img",
        "for n in $(seq 0 127); do [ -e /dev/loop$n ] || mknod /dev/loop$n b 7 $n; done",
        `mkdir -p ${target} && mount -o loop /volume.img ${target}`,
    ].join(" && ");
