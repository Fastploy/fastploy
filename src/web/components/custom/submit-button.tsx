import { useFormStatus } from "react-dom";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";

/** A form's submit button, busy while its form's action runs or, for a form saved with `onSubmit`, while `pending`. */
export function SubmitButton(props: {
    children: React.ReactNode;
    className?: string;
    pending?: boolean;
    autoFocus?: boolean;
}) {
    const pending = useFormStatus().pending || props.pending === true;
    return (
        <Button type="submit" className={props.className} disabled={pending} autoFocus={props.autoFocus}>
            {pending ? <Spinner className="size-6" /> : props.children}
        </Button>
    );
}
