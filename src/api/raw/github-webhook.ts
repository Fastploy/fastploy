import githubWebhookService from "@/server/connections/github-webhook.service";
import { bytesWithin } from "@/server/utils/limited-body.utils";

/** The largest payload GitHub sends. */
const MAX_PAYLOAD_BYTES = 25 * 1024 * 1024;

export async function githubWebhook(request: Request) {
    const signature = request.headers.get("x-hub-signature-256");
    const deliveryId = request.headers.get("x-github-delivery");
    const event = request.headers.get("x-github-event");
    const unsigned = () => Response.json({ status: "error", message: "Invalid webhook signature." }, { status: 401 });
    if (!deliveryId || !event || !signature) return unsigned();
    const rawBody = await bytesWithin(request, MAX_PAYLOAD_BYTES);
    if (!rawBody)
        return Response.json({ status: "error", message: "The webhook payload is too large." }, { status: 413 });
    if (!githubWebhookService.verifySignature(rawBody, signature)) return unsigned();
    let payload: unknown;
    try {
        payload = JSON.parse(rawBody.toString("utf8"));
    } catch {
        return Response.json({ status: "error", message: "Invalid webhook payload." }, { status: 400 });
    }
    const result = await githubWebhookService.handle({ deliveryId, event, payload });
    return Response.json({ status: "success", data: result }, { status: 202 });
}
