import type { ZodObject, z } from "zod";
import type { FormZodErrorValidationCallback } from "@/shared/api/problem";
import { ServiceException } from "./service.exception.model";

export class FormValidationException<T extends ZodObject> extends ServiceException {
    constructor(
        message: string,
        public readonly errors: FormZodErrorValidationCallback<z.infer<T>> | null,
    ) {
        super(message);
        this.name = FormValidationException.name;
        Error.captureStackTrace(this, this.constructor);
    }
}
