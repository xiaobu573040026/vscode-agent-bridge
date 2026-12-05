import type { JsonSchema } from "./types";

export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ValidationError";
  }
}

function describeType(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  return typeof v;
}

/** Validate and coerce a value against the JSON Schema subset used by tools. */
export function validate(schema: JsonSchema, value: unknown, path = "args"): unknown {
  if (value === undefined || value === null) return value;

  switch (schema.type) {
    case "string": {
      if (typeof value !== "string") throw new ValidationError(path + " must be a string, got " + describeType(value));
      if (schema.enum && !schema.enum.includes(value)) {
        throw new ValidationError(path + " must be one of: " + schema.enum.join(", ") + " (got " + value + ")");
      }
      return value;
    }
    case "number":
    case "integer": {
      const n = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
      if (typeof n !== "number" || Number.isNaN(n)) {
        throw new ValidationError(path + " must be a number, got " + describeType(value));
      }
      if (schema.type === "integer" && !Number.isInteger(n)) {
        throw new ValidationError(path + " must be an integer, got " + n);
      }
      if (schema.minimum !== undefined && n < schema.minimum) throw new ValidationError(path + " must be >= " + schema.minimum);
      if (schema.maximum !== undefined && n > schema.maximum) throw new ValidationError(path + " must be <= " + schema.maximum);
      return n;
    }
    case "boolean": {
      if (typeof value === "boolean") return value;
      if (value === "true") return true;
      if (value === "false") return false;
      throw new ValidationError(path + " must be a boolean, got " + describeType(value));
    }
    case "array": {
      const arr = Array.isArray(value) ? value : typeof value === "string" ? [value] : undefined;
      if (!arr) throw new ValidationError(path + " must be an array, got " + describeType(value));
      if (!schema.items) return arr;
      return arr.map((item, i) => validate(schema.items as JsonSchema, item, path + "[" + i + "]"));
    }
    case "object": {
      if (typeof value !== "object" || Array.isArray(value) || value === null) {
        throw new ValidationError(path + " must be an object, got " + describeType(value));
      }
      return validateObject(schema, value as Record<string, unknown>, path);
    }
    default:
      return value;
  }
}

export function validateObject(
  schema: JsonSchema,
  input: Record<string, unknown>,
  path = "args",
): Record<string, unknown> {
  const props = schema.properties ?? {};
  const out: Record<string, unknown> = {};

  for (const key of schema.required ?? []) {
    // A REQUIRED field sent as null must not reach the handler as null: it is a
    // missing argument, not a value.
    if (input[key] === undefined || input[key] === null) {
      throw new ValidationError("missing required argument: " + key + (input[key] === null ? " (got null)" : ""));
    }
  }

  for (const [key, propSchema] of Object.entries(props)) {
    const raw = input[key];
    if (raw === undefined || raw === null) {
      // null counts as "not provided" for optional fields: rejecting it breaks
      // clients that serialise absent values as null.
      if (propSchema.default !== undefined && raw === undefined) out[key] = propSchema.default;
      continue;
    }
    out[key] = validate(propSchema, raw, path + "." + key);
  }

  if (schema.additionalProperties !== false) {
    for (const [key, raw] of Object.entries(input)) {
      if (!(key in props) && raw !== undefined) out[key] = raw;
    }
  }
  return out;
}
