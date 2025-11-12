import { z } from 'zod';
import { FormattedError, formatZodError } from '../lib/zodErrorFormatter';

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SLUG_RE = /^[A-Za-z0-9._:-]+$/;

// Trim and validate the ID using preprocess (for Zod compatibility)
const deviceIdSchema = z.preprocess(
    (val) => (typeof val === 'string' ? val.trim() : val),
    z
        .string()
        .min(1, 'Device ID is required and must be a string')
        .min(3, 'Device ID must be at least 3 characters long')
        .max(64, 'Device ID must be at most 64 characters long')
        .refine((v) => UUID_V4_RE.test(v) || SLUG_RE.test(v), {
            message:
                'Device ID must be a UUID v4 or contain only letters, digits, dot (.), underscore (_), hyphen (-), or colon (:)',
        })
);

export const deviceRegisterValidation = z.object({
    id: deviceIdSchema,
});

export const deviceFindValidation = z.object({
    id: deviceIdSchema,
});

export const validateDeviceId = (
    id: string
): { id: string | null; success: boolean; error: FormattedError | null } => {
    const result = deviceIdSchema.safeParse(id);

    if (!result.success) {
        // Return consistent formatted Zod error
        return {
            id: null,
            success: false,
            error: formatZodError(result.error),
        };
    }

    return {
        id: result.data as string, // already trimmed
        success: true,
        error: null,
    };
};
