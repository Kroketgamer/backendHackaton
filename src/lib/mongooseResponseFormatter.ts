// utils/mongooseResponseFormatter.ts
import { Error as MongooseError } from 'mongoose';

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

function isValidationError(err: any): err is MongooseError.ValidationError {
  return err && (err.name === 'ValidationError' || err instanceof (MongooseError as any).ValidationError);
}

function isCastError(err: any): err is MongooseError.CastError {
  return err && (err.name === 'CastError' || err instanceof (MongooseError as any).CastError);
}

function extractDuplicateKeyErrors(err: any) {
  // MongoServerError / BulkWriteError for duplicate key
  // Most common signature: err.code === 11000 and err.keyValue is available
  const out: Array<{ field: string; message: string; code?: string }> = [];

  // Single write duplicate key
  if (err && (err.code === 11000 || err.code === 11001)) {
    if (err.keyValue && typeof err.keyValue === 'object') {
      for (const [k, v] of Object.entries(err.keyValue)) {
        out.push({
          field: k,
          message: `Duplicate value "${v as string}" for unique field "${k}"`,
          code: 'DuplicateKey',
        });
      }
      return out;
    }

    // Fallback: parse from message
    const msg: string = String(err.message || '');
    // Try to pull field between index: and dup key
    const matchField = msg.match(/index:\s*([^\s]+)\s/);
    const fieldFromIndex = matchField?.[1]?.split('_')[0]; // e.g., "deviceIdentifier_1" → "deviceIdentifier"
    out.push({
      field: fieldFromIndex || 'general',
      message: 'Duplicate key error',
      code: 'DuplicateKey',
    });
    return out;
  }

  // Bulk write duplicate keys
  if (Array.isArray(err?.writeErrors)) {
    err.writeErrors.forEach((we: any) => {
      if (we?.code === 11000 || we?.code === 11001) {
        if (we?.err?.keyValue && typeof we.err.keyValue === 'object') {
          for (const [k, v] of Object.entries(we.err.keyValue)) {
            out.push({
              field: k,
              message: `Duplicate value "${v as string}" for unique field "${k}"`,
              code: 'BulkWriteDuplicateKey',
            });
          }
        } else {
          out.push({
            field: 'general',
            message: 'Duplicate key in bulk write',
            code: 'BulkWriteDuplicateKey',
          });
        }
      }
    });
  }

  return out;
}

export function formatMongooseError(error: any): Array<{ field: string; message: string; code?: string }> {
  if (!error) {
    return [{
      field: 'general',
      message: 'Unknown error',
      code: 'UnknownError',
    }];
  }

  // 1) ValidationError (schema validators, required, min/max, enum, etc.)
  if (isValidationError(error)) {
    const errs = error.errors || {};
    const formatted: Array<{ field: string; message: string; code?: string }> = [];
    for (const key of Object.keys(errs)) {
      const e = errs[key];
      formatted.push({
        field: e?.path || key || 'general',
        message: e?.message || 'Validation error',
        code: 'ValidationError',
      });
    }
    if (formatted.length > 0) return formatted;

    // Fallback if structure is unusual
    return [{
      field: 'general',
      message: error.message || 'Validation error',
      code: 'ValidationError',
    }];
  }

  // 2) CastError (invalid ObjectId or type conversion)
  if (isCastError(error)) {
    return [{
      field: (error as any).path || 'general',
      message: `Invalid value for "${(error as any).path}": ${(error as any).value}`,
      code: 'CastError',
    }];
  }

  // 3) Duplicate key errors (single or bulk)
  const dup = extractDuplicateKeyErrors(error);
  if (dup.length > 0) return dup;

  // 4) Other Mongo/Mongoose op errors: try to surface path & message if present
  if (error?.path || error?.message) {
    return [{
      field: error.path || 'general',
      message: error.message || 'Mongoose error',
      code: error.code ? String(error.code) : 'MongooseError',
    }];
  }

  // 5) Generic fallback
  return [{
    field: 'general',
    message: error?.message || 'An unknown error occurred',
    code: error?.code ? String(error.code) : 'UnknownError',
  }];
}

export function createSuccessResponse<T>(data: T, message: string = 'Operation successful'): ApiResponse<T> {
  return {
    success: true,
    message,
    data
  };
}

export function createErrorResponse(error: any, message?: string): ApiResponse {
  const errors = formatMongooseError(error);
  return {
    success: false,
    message: message || (errors.length === 1 ? errors[0].message : 'Operation failed'),
    errors
  };
}
