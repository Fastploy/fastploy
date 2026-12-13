import type { DeploymentStage } from "./deployment-info.model";

export class ServiceException extends Error {
    constructor(message: string) {
        super(message);
        this.name = ServiceException.name;
        Error.captureStackTrace(this, this.constructor);
    }
}

/** Too many calls in a while: the API answers 429, and the dashboard shows the message like any other. */
export class TooManyRequestsException extends ServiceException {
    constructor(
        message = "Too many attempts. Try again in one minute.",
        /** Seconds until the client may try again, which the API sends as `Retry-After`. */
        readonly retryAfterSeconds?: number,
    ) {
        super(message);
        this.name = TooManyRequestsException.name;
    }
}

/** The requester may not do this. The REST API answers 403; the dashboard shows the message like any other. */
export class ForbiddenException extends ServiceException {
    constructor(message: string) {
        super(message);
        this.name = ForbiddenException.name;
    }
}

/** Something else runs on it now, such as another deployment; trying again once it ends can succeed. The REST API answers 409. */
export class ConflictException extends ServiceException {
    constructor(message: string) {
        super(message);
        this.name = ConflictException.name;
    }
}

/**
 * A Server Fastploy cannot reach right now, such as one whose Agent is not connected: expected while it is offline,
 * not a fault. The API answers 503 with the code `compute_offline`.
 */
export class ServerOfflineException extends ServiceException {
    constructor(message: string) {
        super(message);
        this.name = ServerOfflineException.name;
    }
}

/** A deployment that cannot succeed by retrying, such as one whose Build already failed. */
export class DeploymentFailedException extends ServiceException {
    constructor(
        message: string,
        readonly stage: DeploymentStage = "CONFIG",
    ) {
        super(message);
        this.name = DeploymentFailedException.name;
    }
}

/**
 * A deployment attempt that failed with an error that may pass: its request stays open and the worker runs it again.
 * The worker's callers retry on it; a request a person made answers that the Deployment started.
 */
export class DeploymentRetryingError extends Error {
    constructor(
        readonly deploymentId: string,
        cause: unknown,
    ) {
        super(cause instanceof Error ? cause.message : String(cause), { cause });
        this.name = DeploymentRetryingError.name;
    }
}

/** For a deploy a person asked for: the Deployment whose attempt may recover, or the error that ended it. */
export function startedAnyway(error: unknown): string {
    if (error instanceof DeploymentRetryingError) return error.deploymentId;
    throw error;
}

export class ApiUnauthorizedException extends Error {
    public readonly statusCode = 401;
    public readonly title: string;

    constructor(title?: string, message?: string) {
        super(message || "Authentication checks did not pass for this request.");
        this.title = title || "Unauthorized";
        this.name = ApiUnauthorizedException.name;
        Error.captureStackTrace(this, this.constructor);
    }
}

export class ApiNotFoundException extends Error {
    public readonly statusCode = 404;
    public readonly title: string;

    constructor(title?: string, message?: string) {
        super(message || "The requested resource was not found.");
        this.title = title || "Not Found";
        this.name = ApiNotFoundException.name;
        Error.captureStackTrace(this, this.constructor);
    }
}
