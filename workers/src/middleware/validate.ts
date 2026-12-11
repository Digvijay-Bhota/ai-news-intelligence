/**
 * Request Validation Utilities
 */

import { BadRequestError } from '../utils/errors';

export function requireString(
  value: unknown,
  field: string,
  maxLength: number = 1000
): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new BadRequestError(`${field} is required`);
  }
  const trimmed = value.trim();
  if (trimmed.length > maxLength) {
    throw new BadRequestError(`${field} must be at most ${maxLength} characters`);
  }
  return trimmed;
}

export function requireNumber(
  value: unknown,
  field: string
): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'string') {
    const parsed = parseFloat(value);
    if (!isNaN(parsed)) return parsed;
  }
  throw new BadRequestError(`${field} must be a number`);
}

export function optionalString(value: unknown, maxLength: number = 1000): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  if (trimmed.length > maxLength) {
    throw new BadRequestError(`Field must be at most ${maxLength} characters`);
  }
  return trimmed;
}

export function optionalNumber(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'number') return value;
  if (typeof value === 'string') {
    const parsed = parseFloat(value);
    if (!isNaN(parsed)) return parsed;
  }
  return undefined;
}

export interface BoundedIntParamOptions {
  defaultValue?: number;
  min?: number;
  max?: number;
  clampMax?: boolean;
}

/**
 * Parse a strictly integer URL query parameter, rejecting empty, decimal,
 * negative, non-numeric, or repeated values with `BadRequestError` (400).
 */
export function parseBoundedIntParam(
  searchParams: URLSearchParams,
  name: string,
  options: BoundedIntParamOptions & { defaultValue: number }
): number;
export function parseBoundedIntParam(
  searchParams: URLSearchParams,
  name: string,
  options?: BoundedIntParamOptions
): number | undefined;
export function parseBoundedIntParam(
  searchParams: URLSearchParams,
  name: string,
  options: BoundedIntParamOptions = {}
): number | undefined {
  const { defaultValue, min, max, clampMax = false } = options;
  const values = searchParams.getAll(name);
  if (values.length === 0) return defaultValue;
  if (values.length > 1) {
    throw new BadRequestError(`${name} must not be repeated`);
  }

  const raw = values[0];
  if (!/^\d+$/.test(raw)) {
    const noun = min !== undefined && min >= 1 ? 'a positive integer' : 'a non-negative integer';
    throw new BadRequestError(`${name} must be ${noun}`);
  }

  const parsed = Number(raw);
  if (min !== undefined && parsed < min) {
    throw new BadRequestError(
      min === 1 ? `${name} must be a positive integer` : `${name} must be at least ${min}`
    );
  }
  if (max !== undefined && parsed > max) {
    if (clampMax) return max;
    throw new BadRequestError(`${name} must be at most ${max}`);
  }
  if (!Number.isSafeInteger(parsed)) {
    throw new BadRequestError(`${name} is too large`);
  }
  return parsed;
}
