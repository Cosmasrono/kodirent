export type RowData = Record<string, unknown>;

/** An error whose message is safe to show. */
export class AppError extends Error {}

export function friendly(error: unknown): string {
  if (error instanceof AppError) return error.message;
  return "Could not connect. Check the internet connection and try again.";
}

/** Calls the KodiRent API. A body makes it a POST. The session travels in a cookie. */
export async function api(path: string, body?: RowData): Promise<RowData> {
  let response: Response;
  try {
    response = await fetch("/api" + path, {
      method: body ? "POST" : "GET",
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      credentials: "same-origin",
      cache: "no-store",
    });
  } catch {
    throw new Error("network");
  }
  const data = (await response.json().catch(() => null)) as RowData | null;
  if (!response.ok) {
    throw new AppError(typeof data?.error === "string" ? data.error : "Request failed.");
  }
  return data ?? {};
}

export const textOf = (value: unknown) => (value === null || value === undefined ? "" : String(value));
export const num = (value: unknown) => Number(value ?? 0) || 0;

export function money(value: unknown): string {
  return "KSh " + String(value ?? 0).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/** Today's date in Kenya (UTC+3), as YYYY-MM-DD. */
export function dateToday(): string {
  return new Date(Date.now() + 3 * 3600_000).toISOString().slice(0, 10);
}

export function records(data: RowData, key: string): RowData[] {
  const value = data[key];
  return Array.isArray(value) ? (value as RowData[]) : [];
}

export function byId(rows: RowData[], id: unknown): RowData | undefined {
  return rows.find((row) => row.id === id);
}

/** Opens the phone's camera or file picker. Resolves null if the person cancels. */
export function pickFile(accept: string, camera = false): Promise<File | null> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = accept;
    if (camera) input.setAttribute("capture", "environment");
    input.style.display = "none";
    let done = false;
    const finish = (file: File | null) => {
      if (done) return;
      done = true;
      input.remove();
      resolve(file);
    };
    input.addEventListener("change", () => finish(input.files?.[0] ?? null));
    input.addEventListener("cancel", () => finish(null));
    document.body.appendChild(input);
    input.click();
  });
}

/** Shrinks a photo to at most 1600 px and returns it as base64 JPEG, ready to upload. */
export async function photoToBase64(file: File): Promise<string> {
  if (file.size > 25_000_000) throw new AppError("Choose a photo smaller than 25 MB.");
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
  } catch {
    throw new AppError("Choose a JPEG, PNG or WebP photo.");
  }
  const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  canvas.getContext("2d")!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  const dataUrl = canvas.toDataURL("image/jpeg", 0.85);
  return dataUrl.slice(dataUrl.indexOf(",") + 1);
}

export async function readCsv(file: File): Promise<string> {
  if (file.size > 600_000) throw new AppError("Choose a file smaller than 600 KB.");
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
  } catch {
    throw new AppError("Save the statement as a UTF-8 CSV file and try again.");
  }
}

export async function copyToClipboard(value: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(value);
    return;
  } catch {
    // Fall back for pages served without HTTPS.
  }
  const area = document.createElement("textarea");
  area.value = value;
  area.style.position = "fixed";
  area.style.opacity = "0";
  document.body.appendChild(area);
  area.select();
  document.execCommand("copy");
  area.remove();
}
