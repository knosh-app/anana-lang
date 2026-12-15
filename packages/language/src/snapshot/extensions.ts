import { z } from 'zod';
import type { ScriptValue } from './ananascript/types';
export const extensionIdSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9-]*$/)
  .max(120);
export const extensionVersionSchema = z
  .string()
  .regex(/^\d+\.\d+\.\d+$/)
  .max(40);
export const extensionPlacements = ['palette', 'modal', 'panel', 'peek', 'block'] as const;
const identifier = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/)
  .max(80);
const declarationName = z
  .string()
  .regex(/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/)
  .max(200);
const jsonValue: z.ZodType<ScriptValue> = z.lazy(() =>
  z.union([
    z.null(),
    z.boolean(),
    z.number().finite(),
    z.string(),
    z.array(jsonValue),
    z.record(z.string(), jsonValue),
  ]),
);
export const extensionValuesSchema = z.record(z.string().max(160), jsonValue);
export const extensionConnectionSchema = z
  .object({
    name: identifier,
    origin: z.string().url().max(2048),
    path_prefix: z.string().startsWith('/').max(2048),
    methods: z
      .array(z.enum(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']))
      .min(1)
      .max(7),
    auth_type: z.enum(['none', 'bearer', 'header']),
    owner: z.enum(['user', 'workspace']),
  })
  .strict();
export const extensionManifestSchema = z
  .object({
    id: extensionIdSchema,
    name: z
      .string()
      .regex(/^[a-z0-9][a-z0-9-]*$/)
      .max(80),
    title: z.string().trim().min(1).max(100),
    description: z.string().max(1000),
    version: extensionVersionSchema,
    icon: z
      .string()
      .regex(/^[a-z][a-z0-9-]*$/)
      .max(80),
    requires: z
      .object({
        language: z.literal('ananascript-2'),
        catalogue: z.string().min(1).max(80),
        protocol: z.literal(1),
      })
      .strict(),
    scenes: z.array(declarationName).min(1).max(50),
    commands: z
      .array(
        z
          .object({
            name: z.string().trim().min(1).max(100),
            scene: declarationName,
            placement: z.array(z.enum(extensionPlacements)).min(1).max(5),
          })
          .strict(),
      )
      .min(1)
      .max(50),
    capabilities: z
      .object({
        actions: z.array(identifier).max(100),
        ui: z
          .array(
            z.enum([
              'toast',
              'open',
              'copy',
              'focus',
              'close',
              'push',
              'pop',
              'replace',
              'pop_to_root',
            ]),
          )
          .max(10),
        connections: z.array(extensionConnectionSchema).max(30),
      })
      .strict(),
    preferences: z
      .array(
        z
          .object({
            name: identifier,
            title: z.string().min(1).max(100),
            description: z.string().max(500).optional(),
            type: z.enum([
              'Text',
              'Number',
              'Money',
              'Percent',
              'Boolean',
              'Date',
              'Time',
              'DateTime',
              'Duration',
              'URL',
              'Email',
              'DocumentRef',
            ]),
            required: z.boolean().optional(),
            default: jsonValue.optional(),
          })
          .strict(),
      )
      .max(50),
  })
  .strict();
export type ExtensionManifest = z.infer<typeof extensionManifestSchema>;
