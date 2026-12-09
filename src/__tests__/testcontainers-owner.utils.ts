/** The label that names the CI job a test container belongs to (`FP_TEST_CONTAINER_OWNER` in tests.yml). */
const TEST_CONTAINER_OWNER_LABEL = "com.fastploy.test-owner";

/**
 * Labels a test container with the CI job that started it, so the job removes it even when it is cancelled: Vitest then
 * dies before its teardown, and the CI VM's one Ryuk, which every job shares, removes containers only once no job runs
 * at all.
 */
export function testContainerOwnerLabels(): Record<string, string> {
    const owner = process.env.FP_TEST_CONTAINER_OWNER;
    return owner ? { [TEST_CONTAINER_OWNER_LABEL]: owner } : {};
}

/**
 * Stops a test container after the run. In a CI job, a container the runtime cannot stop is left to the job's
 * "Remove this job's test containers" step, which removes it by its owner label, so the failed stop is reported as a
 * warning and does not fail a run whose tests passed: Docker on the CI VM once refused to stop the integration
 * job's PostgreSQL server ("tried to kill container, but did not receive an exit event") after every spec passed.
 * Outside CI no step would remove it, so the error stands.
 */
export async function stopTestContainer(container: { getId(): string; stop(): Promise<unknown> }): Promise<void> {
    try {
        await container.stop();
    } catch (error) {
        if (!testContainerOwnerLabels()[TEST_CONTAINER_OWNER_LABEL]) throw error;
        console.warn(
            `::warning title=Test container not stopped::Container ${container.getId()} could not be stopped; the job's cleanup step removes it. ${error instanceof Error ? error.message : String(error)}`,
        );
    }
}
