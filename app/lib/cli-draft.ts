import { z } from "zod";

const day = z.iso.date().refine(value => !value.startsWith("0000"));
const clock = z.iso.time({ precision: -1 });
export const cliDraft = z.strictObject({
  title: z.string().trim().min(1).max(120),
  start: day,
  end: day.optional(),
  venue: z.string().trim().max(120).optional(),
  kind: z.enum(["exhibition", "other"]).optional(),
  deadline: z.iso.datetime({ local: true, precision: -1 }).refine(value => value.length === 16 && !value.startsWith("0000")).optional(),
  open: clock.optional(),
  close: clock.optional(),
}).refine(d => (!d.end || d.start <= d.end)
  && ((!d.open && !d.close) || !!(d.open && d.close && d.open < d.close)));

export type CliDraft = z.infer<typeof cliDraft>;

export function draftUrl(circle: string, input: unknown) {
  const url = new URL(circle);
  if (!(url.protocol === "https:" || (url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname)))
    || url.username || url.password || !/^\/c\/[\w-]+\/?$/.test(url.pathname)) {
    throw new Error("サークルのカレンダーURLを指定してください。");
  }
  const result = cliDraft.safeParse(input);
  if (!result.success) throw new Error("タイトル、日付、開場・閉場時刻の組み合わせを確認してください。");
  url.pathname = url.pathname.replace(/\/$/, "") + "/events/new";
  url.search = "";
  url.hash = new URLSearchParams({ draft: JSON.stringify(result.data) }).toString();
  return url.href;
}

export function parseDraft(hash: string) {
  const value = new URLSearchParams(hash.slice(1)).get("draft");
  if (value === null) return;
  try {
    return cliDraft.parse(JSON.parse(value));
  } catch {
    return null;
  }
}
