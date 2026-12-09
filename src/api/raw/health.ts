import controlPlaneHealthService from "@/server/platform/control-plane-health.service";

export async function health() {
    const problems = await controlPlaneHealthService.problems();
    if (problems.length === 0) return Response.json({ status: "ok" });
    return Response.json({ status: "unavailable", problems }, { status: 503 });
}
