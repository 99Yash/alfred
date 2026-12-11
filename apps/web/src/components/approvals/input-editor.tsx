import {
  assertNever,
  fieldValue,
  toolInputFields,
  toJsonValue,
  type FieldSpec,
  type JsonObject,
  type ToolName,
  jsonObjectSchema,
  revealHiddenChars,
} from "@alfred/contracts";
import { Fragment, useState } from "react";
import { AppDateTimePicker, AppInput, AppSelect, AppSwitch, AppTextarea } from "~/components/ui/v2";
import { formatDateTime } from "~/lib/date-format";
import { formatJson, parseJson } from "./format";

type FieldControlSpec = Exclude<FieldSpec, { kind: "boolean" }>;

/**
 * Edit a staged write's input. Controls derive from the tool's zod `inputSchema`
 * (`toolInputFields`), with a raw-JSON fallback. `alfred.run.ask` never gets here.
 */
export function ApprovalInputEditor({
  toolName,
  value,
  onChange,
  disabled,
  idPrefix,
}: {
  toolName: ToolName;
  value: unknown;
  onChange: (value: unknown) => void;
  disabled?: boolean | undefined;
  idPrefix: string;
}) {
  const parsed = jsonObjectSchema.safeParse(value);
  const fieldSpecs = toolInputFields(toolName);

  if (!parsed.success || !fieldSpecs) {
    return <JsonFallbackEditor value={value} onChange={onChange} disabled={disabled} />;
  }

  const record = parsed.data;

  return (
    <div className="grid gap-3 rounded-surface bg-app-bg-2/60 p-3 shadow-[0_0_0_1px_var(--app-bg-a2)] sm:grid-cols-2">
      {fieldSpecs.map((field) => (
        <EditableField
          key={field.key}
          id={`${idPrefix}-${field.key}`}
          field={field}
          record={record}
          disabled={disabled || field.readOnly}
          onChange={(next) => {
            const updated = { ...record };

            if (next === undefined) delete updated[field.key];
            else updated[field.key] = toJsonValue(next);
            onChange(updated);
          }}
        />
      ))}
    </div>
  );
}

/**
 * The same fields as {@link ApprovalInputEditor}, read-only: one label and value per filled
 * field, no controls. Empty fields are left out. Input with no field specs shows as JSON.
 */
export function ApprovalInputFacts({ toolName, value }: { toolName: ToolName; value: unknown }) {
  const parsed = jsonObjectSchema.safeParse(value);
  const fieldSpecs = toolInputFields(toolName);

  if (!parsed.success || !fieldSpecs) {
    return (
      <pre className="overflow-x-auto rounded-surface bg-app-bg-2/60 p-3 font-mono text-[12px] leading-5 whitespace-pre-wrap text-app-fg-3">
        <RevealedText text={formatJson(value)} />
      </pre>
    );
  }

  const record = parsed.data;

  const facts = fieldSpecs.flatMap((field) => {
    const text = factText(field, record);

    return text === null ? [] : [{ field, text }];
  });

  if (facts.length === 0) return null;

  return (
    <dl className="grid grid-cols-[minmax(5rem,auto)_1fr] gap-x-4 gap-y-1.5 text-[13px] leading-5">
      {facts.map(({ field, text }) => (
        <div key={field.key} className="contents">
          <dt className="text-app-fg-2">{field.label}</dt>
          <dd className="min-w-0 wrap-break-word whitespace-pre-wrap text-app-fg-4">
            <RevealedText text={text} />
          </dd>
        </div>
      ))}
    </dl>
  );
}

/**
 * A value as it is sent, with each character that does not show named by its code point in a
 * highlighted chip (`revealHiddenChars`). A view only: the value itself does not change.
 */
function RevealedText({ text }: { text: string }) {
  return revealHiddenChars(text).map((part, index) =>
    part.hidden ? (
      <mark
        // oxlint-disable-next-line react/no-array-index-key -- the parts of one text never reorder, and two parts can read alike.
        key={index}
        title="A character that does not show. It is part of the value."
        className="mx-px rounded-control-xs bg-app-amber-1 px-0.5 font-mono text-[0.85em] text-app-amber-4 shadow-[0_0_0_1px_var(--app-amber-2)]"
      >
        {part.text}
      </mark>
    ) : (
      // oxlint-disable-next-line react/no-array-index-key -- the parts of one text never reorder, and two parts can read alike.
      <Fragment key={index}>{part.text}</Fragment>
    ),
  );
}

/**
 * Under a control whose value holds a character that does not show: the value as it is sent,
 * with each such character named. An input or a textarea cannot mark one, so this line does.
 */
function HiddenCharsNote({ text }: { text: string | null }) {
  if (text === null || !revealHiddenChars(text).some((part) => part.hidden)) return null;

  return (
    <div className="mt-1.5 rounded-control-sm bg-app-amber-1 px-2 py-1.5 text-[11.5px] leading-5 text-app-amber-4 shadow-[0_0_0_1px_var(--app-amber-2)]">
      <p className="font-medium">
        This value has characters that do not show. Each one is named here:
      </p>
      <p className="max-h-32 overflow-y-auto wrap-break-word whitespace-pre-wrap text-app-fg-4">
        <RevealedText text={text} />
      </p>
    </div>
  );
}

/** One field's value as display text, or `null` when it is empty. */
function factText(field: FieldSpec, record: JsonObject): string | null {
  switch (field.kind) {
    case "boolean": {
      const flag = fieldValue(field, record);

      return flag === undefined ? null : flag ? "Yes" : "No";
    }

    case "select": {
      const picked = fieldValue(field, record);

      if (!picked) return null;

      return field.options.find((option) => option.value === picked)?.label ?? picked;
    }

    case "datetime": {
      const iso = fieldValue(field, record);

      return iso ? formatDateTime(iso, { today: "sentence" }) : null;
    }

    case "text":
    case "email":
    case "textarea": {
      const text = fieldValue(field, record);

      if (!text) return null;

      // A blank value hides its row. `trim` also drops a BOM or a line separator, so a value of
      // only hidden characters still shows, and the shown text is never trimmed.
      return text.trim() || revealHiddenChars(text).some((part) => part.hidden) ? text : null;
    }

    case "number":
    case "integer": {
      const numeric = fieldValue(field, record);

      return numeric === undefined ? null : String(numeric);
    }

    case "string_array": {
      const items = fieldValue(field, record);

      return items.length > 0 ? items.join(", ") : null;
    }

    case "json": {
      const raw = fieldValue(field, record);

      return raw === undefined || raw === null ? null : formatJson(raw);
    }

    default:
      return assertNever(field, "field kind");
  }
}

function EditableField({
  id,
  field,
  record,
  disabled,
  onChange,
}: {
  id: string;
  field: FieldSpec;
  record: JsonObject;
  disabled: boolean | undefined;
  onChange: (value: unknown) => void;
}) {
  if (field.kind === "boolean") {
    return (
      <div className="flex min-h-16 items-center justify-between gap-3 rounded-control bg-app-bg-1/70 px-3 py-2 shadow-[0_0_0_1px_var(--app-fg-a1)]">
        <label htmlFor={id} className="min-w-0 text-[12px] font-medium text-app-fg-3">
          {field.label}
        </label>
        <AppSwitch
          id={id}
          checked={fieldValue(field, record) === true}
          disabled={disabled}
          onCheckedChange={(checked) => onChange(checked)}
        />
      </div>
    );
  }

  return (
    <div className={field.multiline ? "sm:col-span-2" : undefined}>
      <label
        htmlFor={id}
        title={field.description}
        className="text-[11px] font-medium tracking-tight text-app-fg-2 uppercase"
      >
        {field.label}
      </label>
      <div className="mt-1.5">
        <FieldControl
          id={id}
          field={field}
          record={record}
          disabled={disabled}
          onChange={onChange}
        />
        <HiddenCharsNote text={factText(field, record)} />
      </div>
    </div>
  );
}

function FieldControl({
  id,
  field,
  record,
  disabled,
  onChange,
}: {
  id: string;
  field: FieldControlSpec;
  record: JsonObject;
  disabled: boolean | undefined;
  onChange: (value: unknown) => void;
}) {
  switch (field.kind) {
    case "select":
      return (
        <AppSelect
          id={id}
          label={field.label}
          value={fieldValue(field, record)}
          onChange={onChange}
          options={field.options}
          clearable={field.optional}
          placeholder={field.optional ? "Any" : "Select…"}
          disabled={disabled}
        />
      );
    case "number":
    case "integer": {
      const numeric = fieldValue(field, record);

      return (
        <AppInput
          id={id}
          type="number"
          inputMode={field.kind === "integer" ? "numeric" : "decimal"}
          min={field.min}
          max={field.max}
          step={field.step ?? (field.kind === "integer" ? 1 : undefined)}
          value={numeric === undefined ? "" : String(numeric)}
          disabled={disabled}
          onChange={(e) => {
            const next = e.target.value.trim();
            onChange(next === "" ? undefined : Number(next));
          }}
          className="[appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
        />
      );
    }

    case "datetime":
      return (
        <AppDateTimePicker
          id={id}
          value={fieldValue(field, record)}
          onChange={onChange}
          disabled={disabled}
        />
      );
    case "string_array":
      return (
        <AppTextarea
          id={id}
          value={fieldValue(field, record).join("\n")}
          rows={3}
          disabled={disabled}
          placeholder="One per line"
          onChange={(e) => {
            const items = e.target.value.split("\n").flatMap((item) => {
              const trimmed = item.trim();

              return trimmed ? [trimmed] : [];
            });

            onChange(items.length > 0 ? items : undefined);
          }}
          className="min-h-24"
        />
      );
    case "json":
      return (
        <JsonField
          id={id}
          value={fieldValue(field, record)}
          disabled={disabled}
          onChange={onChange}
        />
      );
    case "textarea":
      return (
        <AppTextarea
          id={id}
          value={fieldValue(field, record) ?? ""}
          rows={3}
          disabled={disabled}
          onChange={(e) => onChange(emptyToUndefined(e.target.value, field.optional))}
          className="min-h-24"
        />
      );
    case "email":
    case "text":
      return (
        <AppInput
          id={id}
          type={field.kind === "email" ? "email" : "text"}
          value={fieldValue(field, record) ?? ""}
          disabled={disabled}
          onChange={(e) => onChange(emptyToUndefined(e.target.value, field.optional))}
        />
      );
    default:
      return assertNever(field, "field kind");
  }
}

/** An object/array field edited as JSON, committed only when valid. */
function JsonField({
  id,
  value,
  disabled,
  onChange,
}: {
  id: string;
  value: unknown;
  disabled: boolean | undefined;
  onChange: (value: unknown) => void;
}) {
  const [text, setText] = useState(() => formatJson(value));
  const [error, setError] = useState<string | null>(null);
  const [prevValue, setPrevValue] = useState(value);

  if (value !== prevValue) {
    setPrevValue(value);
    setText(formatJson(value));
    setError(null);
  }

  return (
    <div>
      <AppTextarea
        id={id}
        value={text}
        rows={4}
        disabled={disabled}
        spellCheck={false}
        onChange={(e) => {
          setText(e.target.value);
          const parsed = parseJson(e.target.value);

          if (parsed.ok) {
            setError(null);
            onChange(parsed.value);
          } else {
            setError(parsed.message);
          }
        }}
        className="min-h-24 font-mono text-[12px]"
      />
      {error ? <p className="mt-1 text-[11px] text-app-red-4">{error}</p> : null}
    </div>
  );
}

function JsonFallbackEditor({
  value,
  onChange,
  disabled,
}: {
  value: unknown;
  onChange: (value: unknown) => void;
  disabled: boolean | undefined;
}) {
  const [text, setText] = useState(() => formatJson(value));
  const [error, setError] = useState<string | null>(null);
  // Re-seed when the staged value changes. Render-phase state, not a ref, so a
  // bailed-out render discards it too.
  const [prevValue, setPrevValue] = useState(value);

  if (value !== prevValue) {
    setPrevValue(value);
    setText(formatJson(value));
    setError(null);
  }

  return (
    <div className="rounded-surface bg-app-bg-2/60 p-3 shadow-[0_0_0_1px_var(--app-bg-a2)]">
      <p className="text-[12px] leading-5 text-app-fg-3">
        This tool has no structured form yet. Edit the raw input below.
      </p>
      <AppTextarea
        value={text}
        rows={8}
        disabled={disabled}
        spellCheck={false}
        onChange={(e) => {
          setText(e.target.value);
          const parsed = parseJson(e.target.value);

          if (parsed.ok) {
            setError(null);
            onChange(parsed.value);
          } else {
            setError(parsed.message);
          }
        }}
        className="mt-2 min-h-40 font-mono text-[12px]"
      />
      {error ? <p className="mt-1 text-[11px] text-app-red-4">{error}</p> : null}
      <HiddenCharsNote text={formatJson(value)} />
    </div>
  );
}

function emptyToUndefined(value: string, optional: boolean): string | undefined {
  if (value.trim().length === 0 && optional) return undefined;

  return value;
}
