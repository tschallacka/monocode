import type { ComponentProps, ReactNode } from "react";

export const textField =
  "h-8 w-full min-w-0 rounded-md border border-content/10 bg-content/3 px-2.5 text-[12px] text-content outline-none placeholder:text-content/35 focus:border-content/25 disabled:opacity-50";
export const primaryButton =
  "rounded-md bg-selection px-3 py-1.5 text-[12px] font-medium hover:bg-selection-hover disabled:opacity-40";
export const quietButton =
  "rounded-md px-3 py-1.5 text-[12px] text-content/70 hover:bg-content/8 hover:text-content disabled:opacity-40";
export const iconButton =
  "grid size-6 shrink-0 place-items-center rounded-md text-content/50 hover:bg-content/5 hover:text-content disabled:opacity-40 disabled:hover:bg-transparent aria-expanded:bg-content/10 aria-expanded:text-content";

/** SQL, hosts and names: nothing the system should correct. */
export const verbatim = {
  spellCheck: false,
  autoCorrect: "off",
  autoCapitalize: "off",
  autoComplete: "off",
} as const;

export function Field({
  label,
  className = "",
  group = false,
  children,
}: {
  label: string;
  className?: string;
  /** For controls that name themselves; a label would click them again. */
  group?: boolean;
  children: ReactNode;
}) {
  const Tag = group ? "div" : "label";
  return (
    <Tag className={`flex min-w-0 flex-col gap-1 ${className}`}>
      <span className="text-[11px] text-content/50">{label}</span>
      {children}
    </Tag>
  );
}

export function TextField({
  label,
  wrap,
  ...props
}: ComponentProps<"input"> & { label: string; wrap?: string }) {
  return (
    <Field label={label} className={wrap}>
      <input {...verbatim} {...props} className={textField} />
    </Field>
  );
}

export function CheckField({
  label,
  hint,
  ...props
}: Omit<ComponentProps<"input">, "type"> & { label: string; hint?: string }) {
  return (
    <label className="flex items-start gap-2 text-[12px] leading-5 text-content/85">
      <input
        {...props}
        type="checkbox"
        className="mt-1 size-3.5 shrink-0 accent-[var(--color-accent)]"
      />
      <span className="min-w-0">
        {label}
        {hint ? (
          <span className="block text-[11px] leading-4 text-content/45">
            {hint}
          </span>
        ) : null}
      </span>
    </label>
  );
}

export function Problem({ children }: { children: ReactNode }) {
  return (
    <p
      role="alert"
      className="whitespace-pre-wrap break-words text-[12px] leading-snug text-red-400/90 select-text"
    >
      {children}
    </p>
  );
}
