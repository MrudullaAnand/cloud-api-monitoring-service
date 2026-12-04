// Ready-made check templates so users do not have to write rules from scratch.
import { CheckInputSchema, type CheckInput, type IntervalMinutes, type Rule } from "./types.js";

export const TEMPLATE_IDS = ["health-check", "json-field-equals", "fast-response", "auth-endpoint"] as const;
export type TemplateId = (typeof TEMPLATE_IDS)[number];

export interface CheckTemplate {
  id: TemplateId;
  title: string;
  description: string;
  needsJsonField: boolean; // true if the user must also give a field path and expected value
}

export const TEMPLATES: CheckTemplate[] = [
  { id: "health-check", title: "Health check", description: "Status is 200 and the response arrives in under 500 ms.", needsJsonField: false },
  { id: "json-field-equals", title: "JSON field equals value", description: "Status is 200 and a JSON field has the expected value.", needsJsonField: true },
  { id: "fast-response", title: "Fast response", description: "The response arrives in under 1 second.", needsJsonField: false },
  { id: "auth-endpoint", title: "Auth endpoint", description: "Without a token the endpoint answers 401, so it is really protected.", needsJsonField: false },
];

export interface TemplateParams {
  name: string;
  url: string;
  intervalMinutes?: IntervalMinutes;
  field?: string; // only for json-field-equals
  value?: string | number | boolean | null; // only for json-field-equals
}

function rulesFor(id: TemplateId, params: TemplateParams): Rule[] {
  switch (id) {
    case "health-check":
      return [{ type: "status-equals", status: 200 }, { type: "max-response-ms", ms: 500 }];
    case "fast-response":
      return [{ type: "max-response-ms", ms: 1000 }];
    case "auth-endpoint":
      return [{ type: "status-equals", status: 401 }];
    case "json-field-equals":
      if (!params.field || params.value === undefined) {
        throw new Error('Template "json-field-equals" needs a field path and an expected value');
      }
      return [{ type: "status-equals", status: 200 }, { type: "json-field-equals", path: params.field, value: params.value }];
  }
}

/** Builds a validated CheckInput from a template. Throws if the template id or params are invalid. */
export function buildCheckFromTemplate(id: TemplateId, params: TemplateParams): CheckInput {
  if (!TEMPLATES.some((t) => t.id === id)) throw new Error(`Unknown template "${id}"`);
  return CheckInputSchema.parse({
    name: params.name,
    url: params.url,
    method: "GET",
    rules: rulesFor(id, params),
    intervalMinutes: params.intervalMinutes ?? 5,
  });
}
