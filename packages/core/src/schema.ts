import { z } from "zod";

export const HttpMethodSchema = z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]);

export const TemplateStringSchema = z.string();

export const ComparisonLevelSchema = z.enum(["structural", "value"]);

export const IgnoreRuleSchema = z.object({
  path: z.string(),
  reason: z.string().optional(),
});

export const ToleranceRuleSchema = z.object({
  path: z.string(),
  type: z.enum(["numeric", "date"]),
  epsilon: z.number().optional(),
  windowMs: z.number().optional(),
});

export const OrderingRuleSchema = z.object({
  path: z.string(),
  sortKey: z.string().optional(),
});

export const ValidationRulesSchema = z.object({
  ignore: z.array(IgnoreRuleSchema).optional(),
  mask: z.array(z.string()).optional(),
  tolerance: z.array(ToleranceRuleSchema).optional(),
  ordering: z.array(OrderingRuleSchema).optional(),
});

export const EndpointSchema = z.object({
  id: z.string(),
  name: z.string(),
  method: HttpMethodSchema,
  path: TemplateStringSchema,
  pathParameters: z.record(z.string(), TemplateStringSchema).optional(),
  queryParameters: z.record(z.string(), TemplateStringSchema).optional(),
  body: z.unknown().optional(),
  bodyRaw: z.string().optional(),
  dependsOn: z.array(z.string()).optional(),
  captureAs: z.string().optional(),
  captureMap: z.record(z.string(), z.string()).optional(),
  expectedStatusCode: z.number().int().optional(),
  comparisonLevel: ComparisonLevelSchema.optional(),
  validationRules: ValidationRulesSchema.optional(),
  /** When true, the new API is allowed to ADD fields the old one didn't return
   *  without failing parity (a superset is OK). Models the common case where a
   *  migration intentionally enriches a response. Applies to both structural
   *  and value comparison. Falls back to the group default, then false. */
  allowSuperset: z.boolean().optional(),
  verifyByReadback: z.boolean().optional(),
  /** Marks an endpoint that performs a multipart/file upload. These cannot be
   *  exercised automatically (multipart bodies are not synthesized) and must be
   *  verified by a human. The orchestrator escalates them to a `needs-human`
   *  result instead of silently skipping them. */
  fileUpload: z.boolean().optional(),
});

export const AuthSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("querystring"),
    params: z.record(z.string(), z.string()),
  }),
  z.object({
    type: z.literal("bearer"),
    tokenEndpoint: z.string().url(),
    clientId: z.string(),
    clientSecret: z.string(),
  }),
  z.object({
    type: z.literal("cookie"),
    loginEndpoint: z.string(),
    usernameField: z.string(),
    passwordField: z.string(),
  }),
  z.object({
    type: z.literal("apikey"),
    header: z.string(),
    value: z.string(),
  }),
  z.object({
    type: z.literal("custom"),
    script: z.string(),
  }),
]);

export const EnvironmentSchema = z.object({
  name: z.string(),
  baseUrl: z.string().url(),
  auth: AuthSchema,
  secrets: z.record(z.string(), z.string()).optional(),
});

export const EndpointGroupSchema = z.object({
  id: z.string(),
  name: z.string(),
  baseRoute: z.string().optional(),
  /** Group-level default for allowSuperset. Per-endpoint allowSuperset overrides
   *  this; this overrides the orchestrator default (false). */
  allowSuperset: z.boolean().optional(),
  endpoints: z.array(EndpointSchema),
});

export const ProjectConfigSchema = z.object({
  name: z.string(),
  environments: z.array(EnvironmentSchema),
  groups: z.array(z.string()),
});

export type HttpMethod = z.infer<typeof HttpMethodSchema>;
export type TemplateString = z.infer<typeof TemplateStringSchema>;
export type ComparisonLevel = z.infer<typeof ComparisonLevelSchema>;
export type IgnoreRule = z.infer<typeof IgnoreRuleSchema>;
export type ToleranceRule = z.infer<typeof ToleranceRuleSchema>;
export type OrderingRule = z.infer<typeof OrderingRuleSchema>;
export type ValidationRules = z.infer<typeof ValidationRulesSchema>;
export type Endpoint = z.infer<typeof EndpointSchema>;
export type Auth = z.infer<typeof AuthSchema>;
export type Environment = z.infer<typeof EnvironmentSchema>;
export type EndpointGroup = z.infer<typeof EndpointGroupSchema>;
export type ProjectConfig = z.infer<typeof ProjectConfigSchema>;

/** `migration.json`. Deliberately non-strict: keys written by older versions
 *  (`target`, `fixAdapter`, `codebasePath`, ...) are tolerated and stripped. */
export const MigrationConfigSchema = z.object({
  name: z.string(),
  groups: z.array(z.string()),
});
export type MigrationConfig = z.infer<typeof MigrationConfigSchema>;
