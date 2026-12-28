"use client";

import { useEffect, useId, useRef, useState } from "react";
import { Camera, Image as ImageIcon, Trash2 } from "lucide-react";
import { AppError, pickFile, photoToBase64, records, textOf, type RowData } from "./client";

/** Ordered [value, label] pairs. Arrays keep the order (object keys like "12" would be re-sorted). */
export type Choices = [string, string][];

export type FieldSpec = {
  key: string;
  label: string;
  initial?: string;
  choices?: Choices;
  numeric?: boolean;
  multiline?: boolean;
  secret?: boolean;
  email?: boolean;
  optional?: boolean;
};

export type DialogRequest =
  | { kind: "form"; title: string; fields: FieldSpec[]; photo: boolean; resolve: (value: RowData | null) => void }
  | { kind: "choice"; title: string; body: string; choices: Choices; resolve: (value: string | null) => void }
  | { kind: "ticket"; item: RowData; choices: Choices; resolve: (value: string | null) => void }
  | { kind: "content"; title: string; content: React.ReactNode; resolve: (value: null) => void };

function Dialog({
  title,
  onClose,
  children,
  actions,
}: {
  title: string;
  onClose: () => void;
  children: React.ReactNode;
  actions: React.ReactNode;
}) {
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  // Capture before child fields receive their initial focus.
  const [trigger] = useState(() => typeof document === "undefined" ? null : document.activeElement);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const focusable = () => Array.from(dialog.querySelectorAll<HTMLElement>(
      'a[href], button:not(:disabled), input:not(:disabled):not([type="hidden"]), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])',
    )).filter((element) => element.getClientRects().length > 0 && !element.closest("[inert]"));

    if (!dialog.contains(document.activeElement)) (focusable()[0] ?? dialog).focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        closeRef.current();
      }
      if (event.key !== "Tab") return;
      const targets = focusable();
      const first = targets[0];
      const last = targets[targets.length - 1];
      if (!first) {
        event.preventDefault();
        dialog.focus();
      } else if (event.shiftKey && (document.activeElement === first || document.activeElement === dialog)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (document.activeElement === last || document.activeElement === dialog)) {
        event.preventDefault();
        first.focus();
      }
    };
    const keepFocusInside = (event: FocusEvent) => {
      if (event.target instanceof Node && !dialog.contains(event.target)) (focusable()[0] ?? dialog).focus();
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("focusin", keepFocusInside);
    return () => {
      document.body.style.overflow = previousOverflow;
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("focusin", keepFocusInside);
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({ preventScroll: true });
    };
  }, [trigger]);
  return (
    <div className="scrim" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <div ref={dialogRef} className="dialog" role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1}>
        <h2 id={titleId}>{title}</h2>
        <div className="dialog-body">{children}</div>
        <div className="dialog-actions">{actions}</div>
      </div>
    </div>
  );
}

function OptionButtons({ choices, onSelect }: { choices: Choices; onSelect: (value: string) => void }) {
  return (
    <>
      {choices.map(([value, label]) => (
        <button key={value} type="button" className="btn btn-outline" onClick={() => onSelect(value)}>
          {label}
        </button>
      ))}
    </>
  );
}

function FormDialog({ request }: { request: Extract<DialogRequest, { kind: "form" }> }) {
  const formId = useId();
  const formRef = useRef<HTMLFormElement>(null);
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(request.fields.map((field) => [field.key, field.initial ?? ""])),
  );
  const [problems, setProblems] = useState<Record<string, string>>({});
  const [photo, setPhoto] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [choosing, setChoosing] = useState(false);

  async function choosePhoto(camera: boolean) {
    setChoosing(true);
    setError(null);
    try {
      const file = await pickFile("image/*", camera);
      if (file) setPhoto(await photoToBase64(file));
    } catch (failure) {
      setError(failure instanceof AppError ? failure.message : "Could not open the camera or gallery.");
    } finally {
      setChoosing(false);
    }
  }

  function submit(event: React.FormEvent) {
    event.preventDefault();
    const found: Record<string, string> = {};
    // Amounts may be typed as "4,000" or "4 000".
    const read = (field: FieldSpec) => {
      const value = (values[field.key] ?? "").trim();
      return field.numeric ? value.replace(/[,\s]/g, "") : value;
    };
    for (const field of request.fields) {
      const value = read(field);
      if (!value) {
        if (!field.optional) found[field.key] = field.choices ? "Select an option." : "Enter a value.";
      } else if (field.numeric && !/^-?\d+$/.test(value)) {
        found[field.key] = "Enter a whole number.";
      } else if (field.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
        found[field.key] = "Enter a valid email address.";
      }
    }
    setProblems(found);
    const firstProblem = Object.keys(found)[0];
    if (firstProblem) {
      requestAnimationFrame(() => {
        const field = formRef.current?.elements.namedItem(firstProblem);
        if (field instanceof HTMLElement) field.focus();
      });
      return;
    }
    const result: RowData = {};
    for (const field of request.fields) {
      const value = read(field);
      if (value) result[field.key] = field.numeric ? Number(value) : value;
    }
    if (photo) result.photo = photo;
    request.resolve(result);
  }

  const update = (key: string, value: string) => {
    setValues((current) => ({ ...current, [key]: value }));
    setProblems(({ [key]: _removed, ...rest }) => rest);
  };

  return (
    <Dialog
      title={request.title}
      onClose={() => request.resolve(null)}
      actions={
        <>
          <button type="button" className="btn btn-text" onClick={() => request.resolve(null)}>
            Cancel
          </button>
          <button type="submit" form={formId} className="btn btn-primary" disabled={choosing}>
            Continue
          </button>
        </>
      }
    >
      <form ref={formRef} id={formId} onSubmit={submit} noValidate>
        {request.fields.map((field, index) => (
          <label className="field" key={field.key}>
            <span className="field-label">{field.label}{field.optional && !/optional/i.test(field.label) ? " (optional)" : ""}</span>
            <span className={"field-box" + (problems[field.key] ? " invalid" : "")}>
              {field.choices ? (
                <select name={field.key} value={values[field.key]} onChange={(event) => update(field.key, event.target.value)} autoFocus={index === 0}
                  required={!field.optional} aria-invalid={!!problems[field.key]}
                  aria-describedby={problems[field.key] ? `${formId}-${field.key}-error` : undefined}>
                  {!field.choices.some(([value]) => value === "") && <option value="">{field.optional ? "None selected" : "Choose an option"}</option>}
                  {field.choices.map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </select>
              ) : field.multiline ? (
                <textarea name={field.key} value={values[field.key]} rows={4} onChange={(event) => update(field.key, event.target.value)} autoFocus={index === 0}
                  required={!field.optional} aria-invalid={!!problems[field.key]}
                  aria-describedby={problems[field.key] ? `${formId}-${field.key}-error` : undefined} />
              ) : (
                <input
                  name={field.key}
                  value={values[field.key]}
                  type={field.secret ? "password" : "text"}
                  autoCapitalize={field.email ? "none" : undefined}
                  inputMode={field.numeric ? "numeric" : field.email ? "email" : undefined}
                  required={!field.optional}
                  aria-invalid={!!problems[field.key]}
                  aria-describedby={problems[field.key] ? `${formId}-${field.key}-error` : undefined}
                  onChange={(event) => update(field.key, event.target.value)}
                  autoFocus={index === 0}
                />
              )}
            </span>
            {problems[field.key] && (
              <span className="field-note">
                <span className="error" id={`${formId}-${field.key}-error`}>{problems[field.key]}</span>
              </span>
            )}
          </label>
        ))}
        {request.photo && (
          <fieldset style={{ border: 0, padding: 0, margin: 0 }}>
            <legend className="field-label">Photo (optional)</legend>
            <div className="photo-buttons">
            <button type="button" className="btn btn-outline small" disabled={choosing} onClick={() => choosePhoto(true)}>
              <Camera size={18} aria-hidden="true" /> Take photo
            </button>
            <button type="button" className="btn btn-outline small" disabled={choosing} onClick={() => choosePhoto(false)}>
              <ImageIcon size={18} aria-hidden="true" /> Choose photo
            </button>
            </div>
          </fieldset>
        )}
        {choosing && <p className="small" role="status">Preparing your photo…</p>}
        {photo && <>
          <img className="preview" src={`data:image/jpeg;base64,${photo}`} alt="Selected photo" />
          <button type="button" className="btn btn-text small" disabled={choosing} onClick={() => setPhoto(null)}>
            <Trash2 size={16} aria-hidden="true" /> Remove photo
          </button>
        </>}
        {error && <p className="error-text" role="alert">{error}</p>}
      </form>
    </Dialog>
  );
}

function ChoiceDialog({ request }: { request: Extract<DialogRequest, { kind: "choice" }> }) {
  return (
    <Dialog
      title={request.title}
      onClose={() => request.resolve(null)}
      actions={
        <button type="button" className="btn btn-text" onClick={() => request.resolve(null)}>
          Close
        </button>
      }
    >
      {request.body && <p style={{ marginTop: 0, marginBottom: 16 }}>{request.body}</p>}
      <OptionButtons choices={request.choices} onSelect={request.resolve} />
    </Dialog>
  );
}

function RequestPhoto({ id, label }: { id: unknown; label: string }) {
  const [failed, setFailed] = useState(false);
  if (failed) return <p>Photo unavailable.</p>;
  return <img className="photo" src={`/api/photos/${textOf(id)}`} alt={`${label} photo`} onError={() => setFailed(true)} />;
}

function TicketDialog({ request }: { request: Extract<DialogRequest, { kind: "ticket" }> }) {
  const item = request.item;
  return (
    <Dialog
      title={`${textOf(item.category)} · #${textOf(item.id)}`}
      onClose={() => request.resolve(null)}
      actions={
        <button type="button" className="btn btn-text" onClick={() => request.resolve(null)}>
          Close
        </button>
      }
    >
      <div>{`${textOf(item.property)} · Room ${textOf(item.room)}`}</div>
      <div className="status">{textOf(item.status)}</div>
      <p style={{ margin: "10px 0 0" }}>{textOf(item.description)}</p>
      {item.bill_id != null && <div>Linked bill #{textOf(item.bill_id)}</div>}
      {records(item, "photos").map((image) => (
        <RequestPhoto key={textOf(image.id)} id={image.id} label={textOf(image.stage)} />
      ))}
      {records(item, "updates").map((update, index) => (
        <p key={index} style={{ margin: "12px 0 0" }}>
          {`${textOf(update.name)} · ${textOf(update.created).slice(0, 10)}\n${textOf(update.body)}`}
        </p>
      ))}
      <div style={{ height: 12 }} />
      <OptionButtons choices={request.choices} onSelect={request.resolve} />
    </Dialog>
  );
}

export function DialogHost({ request }: { request: DialogRequest | null }) {
  if (!request) return null;
  if (request.kind === "form") return <FormDialog request={request} />;
  if (request.kind === "choice") return <ChoiceDialog request={request} />;
  if (request.kind === "content") {
    return (
      <Dialog title={request.title} onClose={() => request.resolve(null)}
        actions={<button type="button" className="btn btn-text" onClick={() => request.resolve(null)}>Close</button>}>
        {request.content}
      </Dialog>
    );
  }
  return <TicketDialog request={request} />;
}
