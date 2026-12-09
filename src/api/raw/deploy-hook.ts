import appService from "@/server/apps/app.service";
import { SERVER_OFFLINE_FIX, UNEXPECTED_ERROR_MESSAGE } from "@/server/utils/api-response.utils";
import { assertRegistrationRateLimit } from "@/server/utils/registration-rate-limit.utils";
import { FormValidationException } from "@/shared/model/form-validation-exception.model";
import { ApiNotFoundException, ServerOfflineException, ServiceException } from "@/shared/model/service.exception.model";

/** The `{ status, message }` body Webhook callers already parse. */
function failure(error: unknown) {
    const answer = (status: number, message: string) =>
        Response.json({ status: "error", message }, { status, headers: { "Cache-Control": "no-store" } });
    if (error instanceof ApiNotFoundException) return answer(404, error.message);
    if (error instanceof ServerOfflineException) return answer(503, `${error.message} ${SERVER_OFFLINE_FIX}`);
    if (error instanceof FormValidationException || error instanceof ServiceException)
        return answer(400, error.message);
    console.error(error);
    return answer(500, UNEXPECTED_ERROR_MESSAGE);
}

async function deploy(request: Request) {
    const url = new URL(request.url);
    const searchParams = url.searchParams;

    const id = searchParams.get("id");
    if (!id) throw new ServiceException("The URL has no Deploy hook ID. Copy the whole Deploy hook URL from the App.");
    const tag = searchParams.get("tag");

    await assertRegistrationRateLimit(request, `webhook:${id}`);
    const app = await appService.getByDeployHookId(id);
    if (!app)
        throw new ApiNotFoundException(
            undefined,
            "No App has this Deploy hook URL. It was replaced or never existed: copy the current one from the App's Settings, Deploy.",
        );

    // A tag is saved on the App first, so the deployment and every later redeploy run that image.
    const origin = { trigger: "deploy-hook", triggeredBy: null } as const;
    const deploymentId =
        tag !== null
            ? await appService.deployImage(app, tag, origin)
            : await appService.buildAndDeploy(app.id, true, undefined, undefined, origin);

    return Response.json({ status: "success", message: "Deployment started.", deploymentId });
}

// react-doctor-disable-next-line react-doctor/webhook-signature-risk -- a Deploy hook is a capability URL, not a signed provider callback: its id is 32 random bytes, shown once to the App's admins and stored only as a SHA-256 hash, the body is never read, and calls are rate limited per id.
export async function deployHook(request: Request) {
    try {
        return await deploy(request);
    } catch (error) {
        return failure(error);
    }
}
