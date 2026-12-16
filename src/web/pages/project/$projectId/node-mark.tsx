import { useState } from "react";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import { ProductIcon } from "@/web/components/custom/product-icons";
import { resolveAppIconSource } from "@/web/lib/utils/app-icon.utils";

/** The App's mark above its card: a database's or template's logo, else the App glyph. */
export function NodeMark({ app }: { app: Pick<AppExtendedModel, "appType" | "iconSource"> }) {
    const source = resolveAppIconSource(app);
    const [failed, setFailed] = useState<string>();
    if (source && failed !== source)
        return <img src={source} alt="" width={13} height={13} onError={() => setFailed(source)} />;
    return <ProductIcon.app aria-hidden="true" />;
}
