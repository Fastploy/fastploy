export type OrganizationIds = {
    organizationId: string;
    computeId: string;
    projectId: string;
    environmentId: string;
    appId: string;
    stackId: string;
    stackDeploymentId: string;
    planId: string;
    variableRequestId: string;
    /** The App's children: a Deployment with its Build, a Volume, a run, a Backup and a Restore. */
    deploymentId: string;
    buildName: string;
    volumeId: string;
    snapshotId: string;
    /** A copy of the Volume kept apart on its Server after a restore on another one. */
    returnedHandle: string;
    runId: string;
    backupId: string;
    restoreId: string;
    /** A Domain of the Organization, and a hostname of App A on it. */
    domainId: string;
    appDomainId: string;
    /** The Backup's schedule, its recovery point and a finished test restore of it. */
    policyId: string;
    recoveryPointId: string;
    verificationId: string;
    /** The App's port, TCP/UDP port and password prompt login. */
    portId: string;
    appPublicPortId: string;
    basicAuthId: string;
    /** Project B, and Project A's second Environment, which the fixture's requests never name. */
    otherProjectId: string;
    otherEnvironmentId: string;
    /** Settings: the owner's own API key and membership, the Member group, and one of each credential. */
    restApiKeyId: string;
    memberId: string;
    userGroupId: string;
    invitationId: string;
    notificationWebhookId: string;
    gitConnectionId: string;
    registryConnectionId: string;
    storageConnectionId: string;
};

export type Fixture = {
    params?: Record<string, string>;
    query?: Record<string, string>;
    body?: unknown;
};
