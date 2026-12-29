const TYPES = new Map([
  ["image/png", "png"],
  ["image/jpeg", "jpg"],
  ["image/gif", "gif"],
  ["image/webp", "webp"],
  ["image/avif", "avif"],
  ["image/bmp", "bmp"],
  ["image/svg+xml", "svg"],
  ["image/x-icon", "ico"],
  ["image/vnd.microsoft.icon", "ico"],
]);

/** The image at `url` within `waitMs` and `mostBytes`, or why there is none to show. */
export const download = async (
  url: string,
  { waitMs, mostBytes }: { readonly waitMs: number; readonly mostBytes: number },
) => {
  const response = await fetch(url, {
    headers: { accept: "image/*" },
    signal: AbortSignal.timeout(waitMs),
  });
  const type = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? "";
  const extension = TYPES.get(type);
  if (!response.ok || response.body === null || extension === undefined) {
    await response.body?.cancel();
    return response.ok ? "didn't send an image" : `answered with status ${response.status}`;
  }
  const parts: Array<Uint8Array> = [];
  let size = 0;
  for await (const part of response.body) {
    size += part.length;
    if (size > mostBytes) return "sent an image that is too large to show here";
    parts.push(part);
  }
  return size === 0 ? "sent an empty image" : { bytes: Buffer.concat(parts), type, extension };
};
