import { Error as MongooseError } from "mongoose";

export interface ApiResponse<T = any> {
  success: boolean;
  message: string;
  data?: T;
  errors?: Array<{
    field: string;
    message: string;
    code?: string;
  }>;
}

/**
 * Formats known Mongoose errors and leaves everything else human-readable.
 */
export function formatMongooseError(error: any): Array<{ field: string; message: string; code?: string }> {
  const errs: Array<{ field: string; message: string; code?: string }> = [];

  // 1️⃣ Mongoose ValidationError
  if (error instanceof MongooseError.ValidationError) {
    for (const [field, err] of Object.entries(error.errors)) {
      errs.push({
        field,
        message: (err as any).message || "Validation failed",
        code: (err as any).kind || "ValidationError",
      });
    }
    return errs;
  }

  // 2️⃣ Mongoose CastError
  if (error instanceof MongooseError.CastError) {
    errs.push({
      field: (error as any).path || "unknown",
      message: `Invalid value for ${error.path}: ${error.value}`,
      code: "CastError",
    });
    return errs;
  }

  // 3️⃣ Duplicate key error
  if (error?.code === 11000 || error?.code === "11000") {
    const fields = Object.keys(error.keyValue || {});
    errs.push({
      field: fields.join(", "),
      message: `Duplicate value for field(s): ${fields.join(", ")}`,
      code: "DuplicateKeyError",
    });
    return errs;
  }

  // 4️⃣ OpenAI / network / generic application errors
  if (error?.response?.status || error?.response?.data) {
    errs.push({
      field: "external",
      message: `External API error: ${error.response.status} ${error.response.statusText || ""}`,
      code: "ExternalAPIError",
    });
    // Add extra context in dev
    if (process.env.NODE_ENV !== "production") {
      const details = JSON.stringify(error.response.data).slice(0, 500);
      errs.push({ field: "external.detail", message: details, code: "ExternalAPIError" });
    }
    return errs;
  }

  // 5️⃣ Plain Error objects or strings
  const msg =
      error?.message ||
      (typeof error === "string" ? error : undefined) ||
      "Unknown error";

  errs.push({
    field: "general",
    message: msg,
    code: error?.name || "GenericError",
  });

  // add full debug info in dev
  if (process.env.NODE_ENV !== "production" && typeof error === "object") {
    errs.push({
      field: "debug",
      message: JSON.stringify(error, Object.getOwnPropertyNames(error)).slice(0, 500),
      code: "DebugInfo",
    });
  }

  return errs;
}

/**
 * Uniform success response
 */
export function createSuccessResponse<T>(
    data: T,
    message: string = "Operation successful"
): ApiResponse<T> {
  return { success: true, message, data };
}

/**
 * Uniform error response with detailed debug info in development
 */
export function createErrorResponse(error: any, message?: string): ApiResponse {
  const errors = formatMongooseError(error);
  const msg = message || errors[0]?.message || "Operation failed";
  return {
    success: false,
    message: msg,
    errors,
  };
}
