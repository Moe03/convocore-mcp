/**
 * JSON schema for the small zod schemas written by hand in src/tools, so a tool's advertised
 * parameters and its validation come from one definition. Covers only the zod types used here.
 */
import { z } from 'zod';

export function toJsonSchema(schema: z.ZodTypeAny): Record<string, unknown> {
  const description = schema.description ? { description: schema.description } : {};
  const def = schema._def;
  switch (def.typeName as z.ZodFirstPartyTypeKind) {
    case z.ZodFirstPartyTypeKind.ZodOptional:
    case z.ZodFirstPartyTypeKind.ZodDefault:
    case z.ZodFirstPartyTypeKind.ZodNullable:
      return { ...toJsonSchema(def.innerType), ...description };
    case z.ZodFirstPartyTypeKind.ZodEffects:
      return { ...toJsonSchema(def.schema), ...description };
    case z.ZodFirstPartyTypeKind.ZodString:
      return { type: 'string', ...description };
    case z.ZodFirstPartyTypeKind.ZodNumber:
      return { type: 'number', ...description };
    case z.ZodFirstPartyTypeKind.ZodBoolean:
      return { type: 'boolean', ...description };
    case z.ZodFirstPartyTypeKind.ZodEnum:
      return { type: 'string', enum: [...def.values], ...description };
    case z.ZodFirstPartyTypeKind.ZodUnion:
      return { anyOf: (def.options as z.ZodTypeAny[]).map(toJsonSchema), ...description };
    case z.ZodFirstPartyTypeKind.ZodArray:
      return { type: 'array', items: toJsonSchema(def.type), ...description };
    case z.ZodFirstPartyTypeKind.ZodObject: {
      const shape = def.shape() as Record<string, z.ZodTypeAny>;
      const required = Object.keys(shape).filter((key) => !shape[key].isOptional());
      return {
        type: 'object',
        properties: Object.fromEntries(Object.entries(shape).map(([key, value]) => [key, toJsonSchema(value)])),
        ...(required.length ? { required } : {}),
        ...(def.unknownKeys === 'strict' ? { additionalProperties: false } : {}),
        ...description,
      };
    }
    default:
      throw new Error(`toJsonSchema: unsupported zod type ${def.typeName}`);
  }
}
