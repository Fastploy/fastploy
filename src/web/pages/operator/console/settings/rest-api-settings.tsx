import { useState } from "react";
import { appContracts } from "@/shared/contracts/app";
import { PLATFORM_TARGET } from "@/shared/model/operator-change.model";
import { Link } from "@/web/components/ui/link";
import { Switch } from "@/web/components/ui/switch";
import { Actions } from "@/web/lib/utils/actions.utils";
import { useAuditReason } from "../../use-audit-reason";
import { useOperatorChange } from "../../use-operator-change";

export default function RestApiSettings({ openApiEnabled }: { openApiEnabled: boolean }) {
    const auditReason = useAuditReason();
    const setEnabled = useOperatorChange(appContracts.setOpenApiSpecEnabled);
    const [isOpenApiEnabled, setIsOpenApiEnabled] = useState(openApiEnabled);
    const [loading, setLoading] = useState(false);

    const handleOpenApiToggle = async (checked: boolean) => {
        const reason = await auditReason(
            {
                title: checked ? "Publish the OpenAPI description?" : "Stop publishing the OpenAPI description?",
                okButton: checked ? "Publish" : "Stop publishing",
            },
            { action: "setOpenApiSpecEnabled", target: PLATFORM_TARGET },
        );
        if (!reason) return;
        const previousState = isOpenApiEnabled;
        try {
            setLoading(true);
            setIsOpenApiEnabled(checked);
            const saved = await setEnabled(
                { body: { enabled: checked, reason } },
                `OpenAPI routes ${checked ? "on" : "off"}`,
                "Saving…",
            );
            if (!saved) setIsOpenApiEnabled(previousState);
        } catch {
            setIsOpenApiEnabled(previousState);
        } finally {
            setLoading(false);
        }
    };

    return (
        <div className="op-set-section">
            <header>
                <h2>OpenAPI description</h2>
                <p>What anyone can read about the REST API without signing in.</p>
            </header>
            <div className="list-group">
                <div className="op-set-row">
                    <div className="stack-2">
                        <span>Publish the OpenAPI description</span>
                        <span>
                            Publishes{" "}
                            <Link href="/api/v1/openapi" target="_blank" className="mono">
                                /api/v1/openapi
                            </Link>{" "}
                            and{" "}
                            <Link href="/api/v1/openapi.json" target="_blank" className="mono">
                                openapi.json
                            </Link>{" "}
                            without sign-in.
                        </span>
                    </div>
                    <Switch
                        aria-label="Publish the OpenAPI description"
                        disabled={loading}
                        checked={isOpenApiEnabled}
                        onCheckedChange={Actions.handler(handleOpenApiToggle)}
                    />
                </div>
            </div>
        </div>
    );
}
