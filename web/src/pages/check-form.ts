// Create or edit a check. The browser checks the obvious mistakes first (faster feedback), but the
// API is the judge: its 400 messages are mapped back onto the fields, and 409 (limit) is explained.
import { errorMessage, message, pageTitle, type App } from "../app.js";
import { button, h, link, replaceChildren, type Child } from "../dom.js";
import { ApiFailure, fieldErrors } from "../errors.js";
import { INTERVALS, type Check, type CheckInput, type Rule, type Template, type TemplateInput } from "../types.js";

type RuleType = Rule["type"];

const RULE_TYPES: { type: RuleType; label: string }[] = [
  { type: "status-equals", label: "Status code equals" },
  { type: "max-response-ms", label: "Response time under (ms)" },
  { type: "json-field-equals", label: "JSON field equals" },
  { type: "body-contains", label: "Body contains text" },
];

const MAX_RULES = 5;

/** What the user typed for one rule (all text, converted on submit). */
interface RuleDraft {
  type: RuleType;
  status: string;
  ms: string;
  path: string;
  value: string;
  text: string;
}

/** key ("name", "rules.0.status", ...) -> the input and the place for its error */
type FieldRegistry = Map<string, { input: HTMLInputElement | HTMLSelectElement; error: HTMLElement }>;

export async function newCheckPage(app: App, view: HTMLElement): Promise<void> {
  replaceChildren(view, pageTitle("New check"), h("p", { class: "loading", role: "status" }, "Loading..."));
  let templates: Template[] = [];
  try {
    templates = await app.api.listTemplates();
  } catch {
    // Templates are a convenience: without them the user can still write rules by hand.
  }
  renderForm(app, view, { mode: "create", templates });
}

export async function editCheckPage(app: App, view: HTMLElement, params: Record<string, string>): Promise<void> {
  replaceChildren(view, pageTitle("Edit check"), h("p", { class: "loading", role: "status" }, "Loading..."));
  try {
    const check = await app.api.getCheck(params["id"]!);
    renderForm(app, view, { mode: "edit", check, templates: [] });
  } catch (error) {
    replaceChildren(view, pageTitle("Edit check"), errorMessage(error), h("p", {}, link("#/", "Back to my checks")));
  }
}

function renderForm(app: App, view: HTMLElement, options: { mode: "create" | "edit"; check?: Check; templates: Template[] }): void {
  const { mode, check, templates } = options;
  const fields: FieldRegistry = new Map();
  let drafts: RuleDraft[] = check ? check.rules.map(toDraft) : [emptyDraft("status-equals")];
  if (!check) drafts[0]!.status = "200";

  // ----- inputs -----
  const templateSelect = h(
    "select",
    { id: "template", name: "template" },
    h("option", { value: "" }, "None: I will write my own rules"),
    ...templates.map((t) => h("option", { value: t.id }, t.title)),
  );
  const templateHelp = h("p", { id: "template-help", class: "hint" }, "Pick a ready-made set of rules, or write your own.");
  templateSelect.setAttribute("aria-describedby", "template-help");

  const name = h("input", { id: "name", name: "name", type: "text", maxlength: 100, required: true, value: check?.name ?? "" });
  const url = h("input", { id: "url", name: "url", type: "url", inputmode: "url", required: true, placeholder: "https://api.example.com/health", value: check?.url ?? "" });
  const interval = h(
    "select",
    { id: "intervalMinutes", name: "intervalMinutes" },
    ...INTERVALS.map((m) => h("option", { value: m, selected: (check?.intervalMinutes ?? 5) === m }, `Every ${m} minutes`)),
  );
  const field = h("input", { id: "field", name: "field", type: "text", placeholder: "data.status" });
  const value = h("input", { id: "value", name: "value", type: "text", placeholder: '"ok"' });

  const templateFields = h(
    "div",
    { class: "template-fields", hidden: true },
    fieldBlock(fields, "field", "JSON field path", field, "Dot path into the JSON body, e.g. data.status or items.0.id"),
    fieldBlock(fields, "value", "Expected value", value, 'JSON value: "ok" (text), 200 (number), true or null. Text without quotes also works.'),
  );
  const rulesBox = h("fieldset", { class: "rules" });
  const summary = h("div", { class: "form-status", tabindex: -1 });
  const submit = h("button", { type: "submit" }, mode === "create" ? "Create check" : "Save changes");

  const form = h(
    "form",
    { novalidate: true, class: "check-form" },
    summary,
    mode === "create" && templates.length > 0
      ? h("div", { class: "field" }, h("label", { for: "template" }, "Template"), templateSelect, templateHelp)
      : null,
    fieldBlock(fields, "name", "Name", name),
    fieldBlock(fields, "url", "URL to check (GET)", url, "Must be a public http:// or https:// address."),
    fieldBlock(fields, "intervalMinutes", "How often", interval),
    templateFields,
    rulesBox,
    h("div", { class: "actions" }, submit, link(check ? `#/checks/${encodeURIComponent(check.id)}` : "#/", "Cancel", { class: "button secondary" })),
  );

  // ----- rules editor -----
  const selectedTemplate = () => templates.find((t) => t.id === templateSelect.value);

  function renderRules(focusKey?: string): void {
    for (const key of [...fields.keys()]) if (key.startsWith("rules")) fields.delete(key);
    const template = selectedTemplate();
    templateFields.hidden = !template?.needsJsonField;
    rulesBox.hidden = template !== undefined;
    if (template) {
      replaceChildren(templateHelp, template.description);
      replaceChildren(rulesBox);
      return;
    }
    replaceChildren(templateHelp, "Pick a ready-made set of rules, or write your own.");

    const rulesError = h("p", { id: "err-rules", class: "field-error", hidden: true, tabindex: -1 });
    fields.set("rules", { input: name, error: rulesError }); // a "rules" error has no single input
    replaceChildren(
      rulesBox,
      h("legend", {}, "Rules: when is the response healthy? (all must pass)"),
      rulesError,
      ...drafts.map((draft, index) => ruleRow(draft, index)),
      drafts.length < MAX_RULES
        ? button("Add rule", () => {
            drafts.push(emptyDraft("max-response-ms"));
            renderRules(`rules.${drafts.length - 1}.type`);
          }, { class: "secondary" })
        : h("p", { class: "hint" }, `At most ${MAX_RULES} rules.`),
    );
    if (focusKey) fields.get(focusKey)?.input.focus();
  }

  function ruleRow(draft: RuleDraft, index: number): HTMLElement {
    const n = index + 1;
    const typeSelect = h(
      "select",
      { id: `rules.${index}.type` },
      ...RULE_TYPES.map((r) => h("option", { value: r.type, selected: r.type === draft.type }, r.label)),
    );
    typeSelect.addEventListener("change", () => {
      draft.type = typeSelect.value as RuleType;
      renderRules(`rules.${index}.type`);
    });

    const input = (key: keyof RuleDraft, label: string, type = "text", hint?: string) => {
      const el = h("input", { id: `rules.${index}.${key}`, type, value: draft[key] });
      if (type === "number") el.setAttribute("inputmode", "numeric");
      el.addEventListener("input", () => {
        draft[key] = el.value as never;
      });
      return fieldBlock(fields, `rules.${index}.${key}`, `${label} (rule ${n})`, el, hint);
    };

    const detail: Child[] =
      draft.type === "status-equals"
        ? [input("status", "Status code", "number")]
        : draft.type === "max-response-ms"
          ? [input("ms", "Milliseconds", "number", "1 to 30000")]
          : draft.type === "json-field-equals"
            ? [input("path", "JSON field path", "text", "e.g. data.status"), input("value", "Expected value", "text", 'e.g. "ok", 200, true or null')]
            : [input("text", "Text", "text")];

    return h(
      "div",
      { class: "rule-row" },
      fieldBlock(fields, `rules.${index}.type`, `Rule ${n}`, typeSelect),
      ...detail,
      drafts.length > 1
        ? button("Remove", () => {
            drafts = drafts.filter((d) => d !== draft);
            renderRules(drafts.length > 0 ? `rules.${Math.min(index, drafts.length - 1)}.type` : undefined);
          }, { class: "secondary", "aria-label": `Remove rule ${n}` })
        : null,
    );
  }

  templateSelect.addEventListener("change", () => renderRules());
  renderRules();

  // ----- submit -----
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    clearErrors(fields, summary);
    const template = selectedTemplate();
    const body = template
      ? templateBody(template, name.value, url.value, interval.value, field.value, value.value)
      : customBody(name.value, url.value, interval.value, drafts);

    const local = validateLocally(body, template);
    if (Object.keys(local).length > 0) {
      showErrors(fields, summary, local);
      return;
    }

    submit.disabled = true;
    try {
      const saved = mode === "create" || !check ? await app.api.createCheck(body) : await app.api.updateCheck(check.id, body as CheckInput);
      app.flash(mode === "create" ? `Check "${saved.name}" created. Its first run is within 5 minutes.` : "Changes saved.");
      app.navigate(`#/checks/${encodeURIComponent(saved.id)}`);
    } catch (error) {
      if (error instanceof ApiFailure && error.status === 409) {
        replaceChildren(summary, message(error.message, "error"), h("p", {}, "See your limits on the ", link("#/usage", "Usage page"), "."));
        summary.focus();
      } else if (error instanceof ApiFailure && error.status === 400) {
        showErrors(fields, summary, fieldErrors(error));
      } else {
        replaceChildren(summary, errorMessage(error));
        summary.focus();
      }
    } finally {
      submit.disabled = false;
    }
  });

  replaceChildren(
    view,
    pageTitle(mode === "create" ? "New check" : `Edit "${check!.name}"`),
    form,
  );
}

// ---------- building the request body ----------

function customBody(name: string, url: string, interval: string, drafts: RuleDraft[]): CheckInput {
  return { name: name.trim(), url: url.trim(), intervalMinutes: Number(interval), rules: drafts.map(fromDraft) };
}

function templateBody(template: Template, name: string, url: string, interval: string, field: string, value: string): TemplateInput {
  return {
    templateId: template.id,
    name: name.trim(),
    url: url.trim(),
    intervalMinutes: Number(interval),
    ...(template.needsJsonField ? { field: field.trim(), value: parseExpected(value) } : {}),
  };
}

function fromDraft(d: RuleDraft): Rule {
  switch (d.type) {
    case "status-equals":
      return { type: d.type, status: toNumber(d.status) };
    case "max-response-ms":
      return { type: d.type, ms: toNumber(d.ms) };
    case "json-field-equals":
      return { type: d.type, path: d.path.trim(), value: parseExpected(d.value) };
    case "body-contains":
      return { type: d.type, text: d.text };
  }
}

function toNumber(text: string): number {
  return text.trim() === "" ? Number.NaN : Number(text);
}

/** "200" -> 200, "true" -> true, "null" -> null, '"ok"' -> "ok", ok -> "ok" */
export function parseExpected(text: string): string | number | boolean | null {
  const trimmed = text.trim();
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed === null || ["string", "number", "boolean"].includes(typeof parsed)) return parsed as string | number | boolean | null;
  } catch {
    // not JSON: plain text
  }
  return text;
}

function toDraft(rule: Rule): RuleDraft {
  const draft = emptyDraft(rule.type);
  if (rule.type === "status-equals") draft.status = String(rule.status);
  if (rule.type === "max-response-ms") draft.ms = String(rule.ms);
  if (rule.type === "body-contains") draft.text = rule.text;
  if (rule.type === "json-field-equals") {
    draft.path = rule.path;
    // A string that looks like JSON ("200", "true") keeps its quotes, so it stays a string.
    draft.value = typeof rule.value === "string" && parseExpected(rule.value) === rule.value ? rule.value : JSON.stringify(rule.value);
  }
  return draft;
}

function emptyDraft(type: RuleType): RuleDraft {
  return { type, status: "", ms: "", path: "", value: "", text: "" };
}

// ---------- validation in the browser (the API checks again) ----------

function validateLocally(body: CheckInput | TemplateInput, template: Template | undefined): Record<string, string> {
  const errors: Record<string, string> = {};
  if (!body.name) errors["name"] = "Enter a name.";
  else if (body.name.length > 100) errors["name"] = "Use at most 100 characters.";
  if (!isHttpUrl(body.url)) errors["url"] = "Enter a full address starting with http:// or https://";

  if (template) {
    const t = body as TemplateInput;
    if (template.needsJsonField && !t.field) errors["field"] = "Enter the JSON field path.";
    return errors;
  }
  (body as CheckInput).rules.forEach((rule, i) => {
    if (rule.type === "status-equals" && !(Number.isInteger(rule.status) && rule.status >= 100 && rule.status <= 599)) {
      errors[`rules.${i}.status`] = "Enter a status code from 100 to 599.";
    }
    if (rule.type === "max-response-ms" && !(Number.isInteger(rule.ms) && rule.ms >= 1 && rule.ms <= 30_000)) {
      errors[`rules.${i}.ms`] = "Enter a whole number from 1 to 30000.";
    }
    if (rule.type === "json-field-equals" && !rule.path) errors[`rules.${i}.path`] = "Enter the JSON field path.";
    if (rule.type === "body-contains" && !rule.text) errors[`rules.${i}.text`] = "Enter the text to look for.";
  });
  return errors;
}

function isHttpUrl(text: string): boolean {
  try {
    const protocol = new URL(text).protocol;
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

// ---------- showing errors next to the fields ----------

/** Label + input + optional hint + a hidden error line, all linked for screen readers. */
function fieldBlock(fields: FieldRegistry, key: string, label: string, input: HTMLInputElement | HTMLSelectElement, hint?: string): HTMLElement {
  const id = input.id || key;
  input.id = id;
  const errorId = `err-${id.replace(/\./g, "-")}`;
  const hintId = hint ? `hint-${id.replace(/\./g, "-")}` : null;
  const error = h("p", { id: errorId, class: "field-error", hidden: true });
  input.setAttribute("aria-describedby", [hintId, errorId].filter(Boolean).join(" "));
  fields.set(key, { input, error });
  return h("div", { class: "field" }, h("label", { for: id }, label), input, hint ? h("p", { id: hintId, class: "hint" }, hint) : null, error);
}

function clearErrors(fields: FieldRegistry, summary: HTMLElement): void {
  replaceChildren(summary);
  for (const { input, error } of fields.values()) {
    input.removeAttribute("aria-invalid");
    error.hidden = true;
    replaceChildren(error);
  }
}

function showErrors(fields: FieldRegistry, summary: HTMLElement, errors: Record<string, string>): void {
  const unplaced: string[] = [];
  let first: HTMLElement | null = null;
  for (const [key, text] of Object.entries(errors)) {
    const target = fields.get(key);
    if (!target || key === "") {
      unplaced.push(key ? `${key}: ${text}` : text);
      continue;
    }
    replaceChildren(target.error, text);
    target.error.hidden = false;
    if (key !== "rules") target.input.setAttribute("aria-invalid", "true");
    first ??= key === "rules" ? target.error : target.input;
  }
  replaceChildren(
    summary,
    message(unplaced.length > 0 ? unplaced.join(" ") : "Please fix the errors marked below.", "error"),
  );
  if (first) first.focus();
  else summary.focus();
}
