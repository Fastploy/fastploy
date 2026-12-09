import githubWebhookService from "@/server/connections/github-webhook.service";

export async function githubWebhook(request: Request) {
    const rawBody = Buffer.from(await request.arrayBuffer());
    const signature = request.headers.get("x-hub-signature-256");
    const deliveryId = request.headers.get("x-github-delivery");
    const event = request.headers.get("x-github-event");
    if (!deliveryId || !event || !githubWebhookService.verifySignature(rawBody, signature)) {
        return Response.json({ status: "error", message: "Invalid webhook signature." }, { status: 401 });
    }
    let payload: unknown;
    try {
        payload = JSON.parse(rawBody.toString("utf8"));
    } catch {
        return Response.json({ status: "error", message: "Invalid webhook payload." }, { status: 400 });
    }
    const result = await githubWebhookService.handle({ deliveryId, event, payload });
    return Response.json({ status: "success", data: result }, { status: 202 });
}
