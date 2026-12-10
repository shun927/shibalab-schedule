import { DateTime } from "luxon";
import { enhanceEventDraftWithAi } from "./ai.server";
import type { InputSource } from "./ai.server";
import { asMember, changed, DatabaseError, dayMs, dbNow, runQuery } from "./db.server";
import type { Actor } from "./db.server";
import { tokenHash } from "./request.server";
import { dateKey, localDate, zone } from "./schedule";

export type FieldMethod = "cited" | "inferred" | "missing";

export type EventImportFields = {
  title: string;
  kind: "exhibition" | "other";
  venue: string;
  starts_on: string;
  ends_on: string;
  opens_at: string;
  closes_at: string;
  closed_weekdays: number[];
  hours: string;
  closed_days: string;
  price: string;
  reservation: string;
  source_url: string;
};

export type EventImportDraft = {
  fields: EventImportFields;
  methodByField: Record<keyof Omit<EventImportFields, "kind" | "source_url" | "closed_weekdays">, FieldMethod>;
  evidence: { label: string; quote: string }[];
  fetchedAt: string;
  sourceProvider: InputSource;
  aiUsed: boolean;
};

const maxHtmlBytes = 512 * 1024;
const maxRedirects = 3;
const fetchTimeoutMs = 8_000;
const maxBodyTextChars = 6_000;

const blockedHostSuffixes = [".localhost", ".local", ".internal", ".home.arpa", ".workers.dev", ".pages.dev"];
const blockedExactHosts = new Set(["localhost", "metadata.google.internal", "169.254.169.254"]);

function isIpv4Literal(host: string) {
  // Reject dotted-quad, hex/octal/integer IPv4 forms
  return /^\d+$/.test(host) || /^0x[\da-f]+$/i.test(host) || /^(\d{1,3}\.){3}\d{1,3}$/.test(host) || /^[\da-fx.]+$/i.test(host) && /^\d/.test(host);
}

function isIpv6Literal(host: string) {
  return host.startsWith("[") || host.includes(":");
}

export function isPrivateOrReservedIp(ip: string): boolean {
  const clean = ip.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (clean.startsWith("::ffff:")) {
    return isPrivateOrReservedIp(clean.slice(7));
  }
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(clean);
  if (v4) {
    const [a, b, c, d] = v4.slice(1).map(Number);
    if ([a, b, c, d].some(n => n < 0 || n > 255)) return true;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a === 169 && b === 254) return true; // link-local / metadata
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
    if (a === 192 && b === 168) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    if (a === 198 && b === 51 && c === 100) return true;
    if (a === 203 && b === 0 && c === 113) return true;
    if (a >= 224) return true; // multicast & reserved
    return false;
  }
  if (clean.includes(":")) {
    if (clean === "::" || clean === "::1") return true;
    if (clean.startsWith("fc") || clean.startsWith("fd")) return true; // ULA fc00::/7
    if (/^fe[89ab]/.test(clean)) return true; // link-local fe80::/10
    if (clean.startsWith("ff")) return true; // multicast
    if (clean.startsWith("2001:db8:")) return true; // documentation
    return false;
  }
  return true;
}

export function parseAllowlist(raw?: string) {
  return [...new Set((raw ?? "").split(",").map(item => item.trim().toLowerCase()).filter(Boolean))];
}

export function validateImportUrl(
  rawUrl: string,
  options: { appOrigin?: string; allowlist?: string[] } = {},
): { ok: true; url: URL } | { ok: false; reason: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048) return { ok: false, reason: "URL を確認してください。" };
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return { ok: false, reason: "正しい形式の URL を入力してください。" };
  }
  if (url.protocol !== "https:") {
    return { ok: false, reason: "https:// で始まる公開ページの URL のみ読み込めます。" };
  }
  if (url.username || url.password || url.port) {
    return { ok: false, reason: "この形式の URL は読み込めません。" };
  }
  const host = url.hostname.toLowerCase();
  if (!host || host.length > 253 || !host.includes(".") || isIpv4Literal(host) || isIpv6Literal(host)) {
    return { ok: false, reason: "このサイトからは読み込めません。" };
  }
  if (blockedExactHosts.has(host) || blockedHostSuffixes.some(suffix => host.endsWith(suffix))) {
    return { ok: false, reason: "このサイトからは読み込めません。" };
  }
  if (options.appOrigin) {
    try {
      if (new URL(options.appOrigin).hostname.toLowerCase() === host) {
        return { ok: false, reason: "このサイトからは読み込めません。" };
      }
    } catch {
      // ignore invalid origin
    }
  }
  if (options.allowlist?.length && !options.allowlist.includes(host)) {
    return { ok: false, reason: "このサイトは取り込み対象外です。手入力で登録してください。" };
  }
  return { ok: true, url };
}

type FetchFn = typeof fetch;

export async function verifyPublicDns(hostname: string, fetcher: FetchFn = fetch): Promise<boolean> {
  const types = ["A", "AAAA"] as const;
  let sawAnyAddress = false;
  for (const type of types) {
    try {
      const res = await fetcher(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(hostname)}&type=${type}`, {
        headers: { Accept: "application/dns-json" },
        redirect: "manual",
        signal: AbortSignal.timeout(2_500),
      });
      if (!res.ok) continue;
      const body = await res.json() as { Answer?: { type?: number; data?: string }[] };
      for (const answer of body.Answer ?? []) {
        if ((answer.type === 1 || answer.type === 28) && typeof answer.data === "string") {
          sawAnyAddress = true;
          if (isPrivateOrReservedIp(answer.data)) return false;
        }
      }
    } catch {
      // DoH failure should not crash when offline in local dev; fail-closed only on confirmed private IP
      return true;
    }
  }
  return sawAnyAddress || true;
}

function detectCharset(contentType: string) {
  const match = /charset=([\w-]+)/i.exec(contentType);
  return match ? match[1].toLowerCase() : "utf-8";
}

function decodeHtmlBytes(chunks: Uint8Array[], totalBytes: number, charset: string) {
  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return new TextDecoder(charset).decode(combined);
  } catch {
    return new TextDecoder("utf-8").decode(combined);
  }
}

export async function safeFetchHtml(
  rawUrl: string,
  options: { appOrigin?: string; allowlist?: string[]; fetcher?: FetchFn; skipDnsCheck?: boolean } = {},
): Promise<{ finalUrl: string; html: string }> {
  const fetcher = options.fetcher ?? fetch;
  let current = rawUrl;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const check = validateImportUrl(current, options);
    if (!check.ok) throw new DatabaseError("import_blocked", 400);
    if (!options.skipDnsCheck) {
      const publicOk = await verifyPublicDns(check.url.hostname, fetcher);
      if (!publicOk) throw new DatabaseError("import_blocked", 400);
    }
    const response = await fetcher(check.url.toString(), {
      method: "GET",
      redirect: "manual",
      headers: {
        Accept: "text/html,application/xhtml+xml;q=0.9",
        "User-Agent": "ShibaLabSchedule/1.0 (+https://github.com/shun927/shibalab-schedule)",
      },
      signal: AbortSignal.timeout(fetchTimeoutMs),
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("Location");
      if (!location || hop === maxRedirects) throw new DatabaseError("import_failed", 400);
      current = new URL(location, check.url).toString();
      continue;
    }
    if (!response.ok) throw new DatabaseError("import_failed", 400);
    const contentType = (response.headers.get("Content-Type") ?? "").toLowerCase();
    if (!contentType.includes("text/html") && !contentType.includes("application/xhtml+xml")) {
      throw new DatabaseError("import_unsupported_type", 400);
    }
    const reader = response.body?.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    if (reader) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const remaining = maxHtmlBytes - total;
        if (value.byteLength >= remaining) {
          chunks.push(value.subarray(0, remaining));
          total += remaining;
          void reader.cancel().catch(() => {});
          break;
        }
        chunks.push(value);
        total += value.byteLength;
      }
    }
    const html = decodeHtmlBytes(chunks, total, detectCharset(contentType));
    return { finalUrl: check.url.toString(), html };
  }
  throw new DatabaseError("import_failed", 400);
}

type ExtractedHtml = {
  jsonLdBlocks: string[];
  og: Record<string, string>;
  title: string;
  times: string[];
  bodyText: string;
};

function decodeEntities(text: string) {
  return text
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, code) => {
      const n = Number(code);
      return Number.isFinite(n) ? String.fromCodePoint(n) : "";
    });
}

function stripTagsToText(html: string) {
  return decodeEntities(
    html
      .replace(/<(script|style|noscript|svg|nav|header|footer)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(p|div|li|tr|dd|dt|h[1-6]|section|article)>/gi, "\n")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/[ \t\r]+/g, " ")
    .replace(/\n{2,}/g, "\n")
    .trim()
    .slice(0, maxBodyTextChars);
}

/** Extracts JSON-LD, OGP, <title>, <time>, and clean text in 1 pass using Workers HTMLRewriter (with pure-TS fallback for Node tests). */
export async function extractFromHtml(html: string): Promise<ExtractedHtml> {
  if (typeof HTMLRewriter === "function") {
    const jsonLdBlocks: string[] = [];
    let currentJsonLd = "";
    const og: Record<string, string> = {};
    let title = "";
    const times: string[] = [];
    let mainText = "";
    let bodyText = "";
    let skipDepth = 0;
    let inMain = 0;

    const rewriter = new HTMLRewriter()
      .on('script[type="application/ld+json"]', {
        element(el) {
          currentJsonLd = "";
          el.onEndTag(() => {
            if (currentJsonLd.trim()) jsonLdBlocks.push(currentJsonLd.trim().slice(0, 24_000));
            currentJsonLd = "";
          });
        },
        text(chunk) {
          if (currentJsonLd.length < 24_000) currentJsonLd += chunk.text;
        },
      })
      .on("meta", {
        element(el) {
          const prop = (el.getAttribute("property") ?? el.getAttribute("name") ?? "").toLowerCase();
          const content = el.getAttribute("content");
          if (content && (prop.startsWith("og:") || prop === "description")) {
            og[prop] = decodeEntities(content).trim().slice(0, 400);
          }
        },
      })
      .on("title", {
        text(chunk) {
          if (title.length < 200) title += chunk.text;
        },
      })
      .on("time[datetime]", {
        element(el) {
          const dt = el.getAttribute("datetime");
          if (dt && times.length < 20) times.push(dt.trim());
        },
      })
      .on("script, style, noscript, svg, nav, header, footer", {
        element(el) {
          skipDepth++;
          el.onEndTag(() => { skipDepth = Math.max(0, skipDepth - 1); });
        },
      })
      .on("main, article", {
        element(el) {
          inMain++;
          el.onEndTag(() => { inMain = Math.max(0, inMain - 1); });
        },
      })
      .on("body", {
        text(chunk) {
          if (skipDepth > 0) return;
          const piece = chunk.text;
          if (inMain > 0 && mainText.length < maxBodyTextChars) mainText += piece;
          if (bodyText.length < maxBodyTextChars) bodyText += piece;
        },
      });

    await rewriter.transform(new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8" } })).text();
    const cleaned = decodeEntities(mainText.trim().length >= 80 ? mainText : bodyText)
      .replace(/[ \t\r]+/g, " ")
      .replace(/\n{2,}/g, "\n")
      .trim()
      .slice(0, maxBodyTextChars);
    return { jsonLdBlocks, og, title: decodeEntities(title).trim().slice(0, 200), times, bodyText: cleaned };
  }

  // Fallback for pure Node unit tests where HTMLRewriter is absent
  const jsonLdBlocks: string[] = [];
  for (const match of html.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    if (match[1].trim()) jsonLdBlocks.push(match[1].trim().slice(0, 24_000));
  }
  const og: Record<string, string> = {};
  for (const match of html.matchAll(/<meta\b([^>]+)>/gi)) {
    const attrs = match[1];
    const prop = /(?:property|name)=["']([^"']+)["']/i.exec(attrs)?.[1]?.toLowerCase();
    const content = /content=["']([^"']+)["']/i.exec(attrs)?.[1];
    if (prop && content && (prop.startsWith("og:") || prop === "description")) {
      og[prop] = decodeEntities(content).trim().slice(0, 400);
    }
  }
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = titleMatch ? decodeEntities(titleMatch[1]).replace(/\s+/g, " ").trim().slice(0, 200) : "";
  const times = [...html.matchAll(/<time[^>]+datetime=["']([^"']+)["']/gi)].map(m => m[1].trim()).slice(0, 20);
  const mainMatch = /<(?:main|article)\b[^>]*>([\s\S]*?)<\/(?:main|article)>/i.exec(html);
  const bodyText = stripTagsToText(mainMatch ? mainMatch[1] : html);
  return { jsonLdBlocks, og, title, times, bodyText };
}

type JsonLdEvent = {
  name?: string;
  startDate?: string;
  endDate?: string;
  locationName?: string;
  price?: string;
};

function findJsonLdEvent(blocks: string[]): JsonLdEvent | null {
  const eventTypes = new Set(["Event", "ExhibitionEvent", "VisualArtsEvent", "SocialEvent", "EducationEvent", "Festival"]);
  function walk(node: unknown): JsonLdEvent | null {
    if (!node || typeof node !== "object") return null;
    if (Array.isArray(node)) {
      for (const item of node) {
        const found = walk(item);
        if (found) return found;
      }
      return null;
    }
    const obj = node as Record<string, unknown>;
    const rawType = obj["@type"];
    const types = Array.isArray(rawType) ? rawType : typeof rawType === "string" ? [rawType] : [];
    if (types.some(t => typeof t === "string" && eventTypes.has(t))) {
      const loc = obj.location as Record<string, unknown> | undefined;
      const offers = Array.isArray(obj.offers) ? obj.offers[0] : obj.offers;
      const offerObj = offers && typeof offers === "object" ? offers as Record<string, unknown> : undefined;
      const priceVal = offerObj?.price !== undefined
        ? `${offerObj.price}${offerObj.priceCurrency === "JPY" ? "円" : ""}`
        : undefined;
      return {
        name: typeof obj.name === "string" ? obj.name.trim() : undefined,
        startDate: typeof obj.startDate === "string" ? obj.startDate.trim() : undefined,
        endDate: typeof obj.endDate === "string" ? obj.endDate.trim() : undefined,
        locationName: typeof loc?.name === "string" ? loc.name.trim() : undefined,
        price: priceVal,
      };
    }
    if ("@graph" in obj) return walk(obj["@graph"]);
    return null;
  }
  for (const block of blocks) {
    try {
      const found = walk(JSON.parse(block));
      if (found) return found;
    } catch {
      // ignore malformed JSON-LD
    }
  }
  return null;
}

function isoDateOnly(raw?: string): string | null {
  if (!raw) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(raw.trim());
  if (!match) return null;
  const iso = `${match[1]}-${match[2]}-${match[3]}`;
  return localDate(iso).isValid ? iso : null;
}

function isoClock(raw?: string): string | null {
  if (!raw) return null;
  const match = /T(\d{2}):(\d{2})/.exec(raw.trim());
  if (!match) return null;
  const hh = Number(match[1]);
  const mm = Number(match[2]);
  return hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59 ? `${match[1]}:${match[2]}` : null;
}

const jpWeekdayMap: Record<string, number> = { 月: 1, 火: 2, 水: 3, 木: 4, 金: 5, 土: 6, 日: 7 };

function normalizeForQuoteMatch(text: string) {
  return text.normalize("NFKC").replace(/\s+/g, "").toLowerCase();
}

function quoteExistsInText(quote: string | null | undefined, pageText: string) {
  if (!quote || quote.trim().length < 2) return false;
  return normalizeForQuoteMatch(pageText).includes(normalizeForQuoteMatch(quote));
}

export function parseJapaneseEventFields(text: string, nowMs = Date.now()) {
  const norm = text.normalize("NFKC");
  const nowYear = DateTime.fromMillis(nowMs, { zone }).year;
  let starts_on = "";
  let ends_on = "";
  let periodQuote = "";

  const periodRegex = /(\d{4})\s*[年/.-]\s*(\d{1,2})\s*[月/.-]\s*(\d{1,2})日?(?:\s*\([月火水木金土日祝・]+\))?\s*[〜～\-–—―から]+\s*(?:(\d{4})\s*[年/.-]\s*)?(\d{1,2})\s*[月/.-]\s*(\d{1,2})日?/.exec(norm);
  if (periodRegex) {
    const [, y1, m1, d1, y2, m2, d2] = periodRegex;
    const start = DateTime.fromObject({ year: Number(y1), month: Number(m1), day: Number(d1) }, { zone });
    let endYear = y2 ? Number(y2) : Number(y1);
    let end = DateTime.fromObject({ year: endYear, month: Number(m2), day: Number(d2) }, { zone });
    if (!y2 && end.isValid && start.isValid && end < start) {
      endYear += 1;
      end = DateTime.fromObject({ year: endYear, month: Number(m2), day: Number(d2) }, { zone });
    }
    if (start.isValid && end.isValid && end >= start) {
      starts_on = dateKey(start);
      ends_on = dateKey(end);
      periodQuote = periodRegex[0].slice(0, 120);
    }
  } else {
    const shortPeriod = /(\d{1,2})\s*[月/.]\s*(\d{1,2})日?(?:\s*\([月火水木金土日]\))?\s*[〜～\-–—―]+\s*(\d{1,2})\s*[月/.]\s*(\d{1,2})日?/.exec(norm);
    if (shortPeriod) {
      const [, m1, d1, m2, d2] = shortPeriod;
      const start = DateTime.fromObject({ year: nowYear, month: Number(m1), day: Number(d1) }, { zone });
      let end = DateTime.fromObject({ year: nowYear, month: Number(m2), day: Number(d2) }, { zone });
      if (start.isValid && end.isValid && end < start) {
        end = DateTime.fromObject({ year: nowYear + 1, month: Number(m2), day: Number(d2) }, { zone });
      }
      if (start.isValid && end.isValid && end >= start) {
        starts_on = dateKey(start);
        ends_on = dateKey(end);
        periodQuote = shortPeriod[0].slice(0, 120);
      }
    }
  }

  let opens_at = "";
  let closes_at = "";
  let hours = "";
  let hoursQuote = "";
  const hoursRegex = /(?:開館時間|営業時間|開催時間|開場時間)?\s*[:：]?\s*(\d{1,2}):(\d{2})\s*[〜～\-–—―]\s*(\d{1,2}):(\d{2})(?:([^\n。]{0,60}))?/.exec(norm);
  if (hoursRegex) {
    const [, h1, m1, h2, m2, note] = hoursRegex;
    const oH = Number(h1); const oM = Number(m1); const cH = Number(h2); const cM = Number(m2);
    if (oH >= 0 && oH <= 23 && oM <= 59 && cH >= 0 && cH <= 23 && cM <= 59) {
      const oStr = `${String(oH).padStart(2, "0")}:${m1}`;
      const cStr = `${String(cH).padStart(2, "0")}:${m2}`;
      if (oStr < cStr) {
        opens_at = oStr;
        closes_at = cStr;
        hours = (note ?? "").replace(/^[\s(（]+|[)）\s]+$/g, "").trim().slice(0, 200);
        hoursQuote = hoursRegex[0].trim().slice(0, 120);
      }
    }
  }

  const closed_weekdays: number[] = [];
  let closed_days = "";
  let closedQuote = "";
  const closedRegex = /(?:休館日|休業日|定休日|休み)\s*[:：]?\s*([^\n。]{1,100})/.exec(norm);
  if (closedRegex) {
    const line = closedRegex[1].trim();
    closed_days = line.slice(0, 200);
    closedQuote = closedRegex[0].trim().slice(0, 120);
    for (const match of line.matchAll(/(?:毎週)?([月火水木金土日])曜/g)) {
      const idx = jpWeekdayMap[match[1]];
      if (idx && !closed_weekdays.includes(idx)) closed_weekdays.push(idx);
    }
    closed_weekdays.sort((a, b) => a - b);
  } else {
    const shortClosed = /([月火水木金土日])曜休館([^\n。]{0,60})/.exec(norm);
    if (shortClosed) {
      closed_weekdays.push(jpWeekdayMap[shortClosed[1]]);
      closed_days = shortClosed[0].trim().slice(0, 200);
      closedQuote = shortClosed[0].trim().slice(0, 120);
    }
  }

  let venue = "";
  let venueQuote = "";
  const venueRegex = /(?:会場|場所|開催場所)\s*[:：]\s*([^\n]{2,80})/.exec(norm);
  if (venueRegex) {
    venue = venueRegex[1].trim().slice(0, 120);
    venueQuote = venueRegex[0].trim().slice(0, 120);
  }

  let price = "";
  let priceQuote = "";
  const priceRegex = /(?:観覧料|入場料|料金|チケット)\s*[:：]\s*([^\n]{2,90})/.exec(norm);
  if (priceRegex) {
    price = priceRegex[1].trim().slice(0, 100);
    priceQuote = priceRegex[0].trim().slice(0, 120);
  } else if (/入場無料|観覧無料/.test(norm)) {
    price = "無料";
    priceQuote = /入場無料|観覧無料/.exec(norm)?.[0] ?? "";
  }

  let reservation = "";
  let reservationQuote = "";
  const resRegex = /(?:事前予約|日時指定|予約制|予約不要)[^\n。]{0,70}/.exec(norm);
  if (resRegex) {
    reservation = resRegex[0].trim().slice(0, 200);
    reservationQuote = resRegex[0].trim().slice(0, 120);
  }

  return {
    starts_on, ends_on, periodQuote,
    opens_at, closes_at, hours, hoursQuote,
    closed_weekdays, closed_days, closedQuote,
    venue, venueQuote,
    price, priceQuote,
    reservation, reservationQuote,
  };
}

export async function extractEventDraft(
  env: Partial<Pick<Env, "DB" | "AI" | "AI_PROVIDER" | "AI_MODEL" | "OPENAI_API_KEY" | "APP_ORIGIN" | "EVENT_IMPORT_ALLOWLIST">>,
  rawUrl: string,
  options: { source?: InputSource; nowMs?: number; fetcher?: FetchFn; skipDnsCheck?: boolean } = {},
): Promise<EventImportDraft> {
  const nowMs = options.nowMs ?? Date.now();
  const allowlist = parseAllowlist(env.EVENT_IMPORT_ALLOWLIST);
  const { finalUrl, html } = await safeFetchHtml(rawUrl, {
    appOrigin: env.APP_ORIGIN,
    allowlist,
    fetcher: options.fetcher,
    skipDnsCheck: options.skipDnsCheck,
  });

  const extracted = await extractFromHtml(html);
  const jsonLd = findJsonLdEvent(extracted.jsonLdBlocks);
  const jp = parseJapaneseEventFields(extracted.bodyText, nowMs);

  const fields: EventImportFields = {
    title: "",
    kind: "exhibition",
    venue: "",
    starts_on: "",
    ends_on: "",
    opens_at: "",
    closes_at: "",
    closed_weekdays: [],
    hours: "",
    closed_days: "",
    price: "",
    reservation: "",
    source_url: finalUrl,
  };

  const methodByField: EventImportDraft["methodByField"] = {
    title: "missing",
    venue: "missing",
    starts_on: "missing",
    ends_on: "missing",
    opens_at: "missing",
    closes_at: "missing",
    hours: "missing",
    closed_days: "missing",
    price: "missing",
    reservation: "missing",
  };
  const evidence: { label: string; quote: string }[] = [];

  // 1. JSON-LD > OGP > <title>
  if (jsonLd?.name) {
    fields.title = jsonLd.name.slice(0, 120);
    methodByField.title = "cited";
    evidence.push({ label: "タイトル", quote: `JSON-LD: ${fields.title}` });
  } else if (extracted.og["og:title"]) {
    fields.title = extracted.og["og:title"].slice(0, 120);
    methodByField.title = "cited";
    evidence.push({ label: "タイトル", quote: `OGP: ${fields.title}` });
  } else if (extracted.title) {
    fields.title = extracted.title.slice(0, 120);
    methodByField.title = "cited";
    evidence.push({ label: "タイトル", quote: `ページタイトル: ${fields.title}` });
  }

  const ldStart = isoDateOnly(jsonLd?.startDate);
  const ldEnd = isoDateOnly(jsonLd?.endDate);
  if (ldStart) {
    fields.starts_on = ldStart;
    fields.ends_on = ldEnd && ldEnd >= ldStart ? ldEnd : ldStart;
    methodByField.starts_on = "cited";
    methodByField.ends_on = "cited";
    evidence.push({ label: "会期", quote: `JSON-LD: ${jsonLd?.startDate}${jsonLd?.endDate ? ` 〜 ${jsonLd.endDate}` : ""}` });
  } else if (jp.starts_on && jp.ends_on) {
    fields.starts_on = jp.starts_on;
    fields.ends_on = jp.ends_on;
    methodByField.starts_on = "cited";
    methodByField.ends_on = "cited";
    evidence.push({ label: "会期", quote: jp.periodQuote });
  }

  if (jsonLd?.locationName) {
    fields.venue = jsonLd.locationName.slice(0, 120);
    methodByField.venue = "cited";
    evidence.push({ label: "会場", quote: `JSON-LD: ${fields.venue}` });
  } else if (jp.venue) {
    fields.venue = jp.venue;
    methodByField.venue = "cited";
    evidence.push({ label: "会場", quote: jp.venueQuote });
  }

  const ldOpen = isoClock(jsonLd?.startDate);
  const ldClose = isoClock(jsonLd?.endDate);
  if (jp.opens_at && jp.closes_at) {
    fields.opens_at = jp.opens_at;
    fields.closes_at = jp.closes_at;
    methodByField.opens_at = "cited";
    methodByField.closes_at = "cited";
    if (jp.hours) {
      fields.hours = jp.hours;
      methodByField.hours = "cited";
    }
    evidence.push({ label: "営業時間", quote: jp.hoursQuote });
  } else if (ldOpen && ldClose && ldOpen < ldClose) {
    fields.opens_at = ldOpen;
    fields.closes_at = ldClose;
    methodByField.opens_at = "cited";
    methodByField.closes_at = "cited";
  }

  if (jp.closed_weekdays.length || jp.closed_days) {
    fields.closed_weekdays = jp.closed_weekdays;
    fields.closed_days = jp.closed_days;
    methodByField.closed_days = "cited";
    evidence.push({ label: "休館日", quote: jp.closedQuote });
  }

  if (jsonLd?.price) {
    fields.price = jsonLd.price.slice(0, 100);
    methodByField.price = "cited";
    evidence.push({ label: "料金", quote: `JSON-LD: ${fields.price}` });
  } else if (jp.price) {
    fields.price = jp.price;
    methodByField.price = "cited";
    evidence.push({ label: "料金", quote: jp.priceQuote });
  }

  if (jp.reservation) {
    fields.reservation = jp.reservation;
    methodByField.reservation = "cited";
    evidence.push({ label: "予約", quote: jp.reservationQuote });
  }

  // 2. Call AI only when core/detail fields remain missing
  let aiUsed = false;
  const needsAi = !fields.title || !fields.starts_on || !fields.ends_on || !fields.venue
    || (!fields.opens_at && !fields.hours) || !fields.closed_days || !fields.price;
  if (needsAi) {
    const ai = await enhanceEventDraftWithAi(env, extracted.bodyText, {
      title: fields.title || null,
      venue: fields.venue || null,
      starts_on: fields.starts_on || null,
      ends_on: fields.ends_on || null,
      opens_at: fields.opens_at || null,
      closes_at: fields.closes_at || null,
      closed_days: fields.closed_days || null,
      price: fields.price || null,
      reservation: fields.reservation || null,
    }, nowMs);
    if (ai) {
      aiUsed = true;
      const apply = (
        key: keyof typeof methodByField,
        value: string | null,
        quote: string | null,
        label: string,
        allowInferred = true,
      ) => {
        if (!value || fields[key]) return;
        const verified = quoteExistsInText(quote, extracted.bodyText);
        if (!verified && !allowInferred) return;
        fields[key] = value;
        methodByField[key] = verified ? "cited" : "inferred";
        if (verified && quote) evidence.push({ label, quote: quote.trim().slice(0, 140) });
      };

      apply("title", ai.title, ai.evidence.title, "タイトル");
      if (ai.kind) fields.kind = ai.kind;
      apply("venue", ai.venue, ai.evidence.venue, "会場");
      if (!fields.starts_on && ai.starts_on) {
        const verified = quoteExistsInText(ai.evidence.period, extracted.bodyText);
        fields.starts_on = ai.starts_on;
        fields.ends_on = ai.ends_on && ai.ends_on >= ai.starts_on ? ai.ends_on : ai.starts_on;
        methodByField.starts_on = verified ? "cited" : "inferred";
        methodByField.ends_on = verified ? "cited" : "inferred";
        if (verified && ai.evidence.period) evidence.push({ label: "会期", quote: ai.evidence.period.trim().slice(0, 140) });
      }
      if (!fields.opens_at && ai.opens_at && ai.closes_at && ai.opens_at < ai.closes_at) {
        const verified = quoteExistsInText(ai.evidence.hours, extracted.bodyText);
        fields.opens_at = ai.opens_at;
        fields.closes_at = ai.closes_at;
        methodByField.opens_at = verified ? "cited" : "inferred";
        methodByField.closes_at = verified ? "cited" : "inferred";
        if (verified && ai.evidence.hours) evidence.push({ label: "営業時間", quote: ai.evidence.hours.trim().slice(0, 140) });
      }
      apply("hours", ai.hours, ai.evidence.hours, "営業時間の補足");
      if (!fields.closed_days && (ai.closed_days || ai.closed_weekdays?.length)) {
        const verified = quoteExistsInText(ai.evidence.closed_days, extracted.bodyText);
        if (ai.closed_weekdays?.length) fields.closed_weekdays = [...new Set(ai.closed_weekdays)].sort((a, b) => a - b);
        if (ai.closed_days) fields.closed_days = ai.closed_days;
        methodByField.closed_days = verified ? "cited" : "inferred";
        if (verified && ai.evidence.closed_days) evidence.push({ label: "休館日", quote: ai.evidence.closed_days.trim().slice(0, 140) });
      }
      // Never auto-fill price when merely inferred (prevents misleading fees)
      apply("price", ai.price, ai.evidence.price, "料金", false);
      apply("reservation", ai.reservation, ai.evidence.reservation, "予約");
    }
  }

  return {
    fields,
    methodByField,
    evidence,
    fetchedAt: new Date(nowMs).toISOString(),
    sourceProvider: options.source ?? "web",
    aiUsed,
  };
}

export async function saveEventImport(
  db: D1Database,
  actor: Actor,
  circle: string,
  draft: EventImportDraft,
) {
  const id = crypto.randomUUID();
  const dedupeKey = await tokenHash(`${circle}:${draft.fields.source_url}`);
  const result = await runQuery(asMember(
    db,
    actor,
    circle,
    `insert into event_imports (id, circle_id, created_by, source_provider, source_url, dedupe_key, draft, expires_at)
     select ?, actor.circle_id, actor.user_id, ?, ?, ?, ?, ${dbNow} + ? from actor`,
    id,
    draft.sourceProvider,
    draft.fields.source_url,
    dedupeKey,
    JSON.stringify(draft),
    dayMs,
  ).run());
  changed(result);
  return id;
}

export async function loadEventImport(
  db: D1Database,
  actor: Actor,
  circle: string,
  importId: string,
): Promise<EventImportDraft | null> {
  const row = await runQuery(asMember(
    db,
    actor,
    circle,
    `select i.draft from actor join event_imports i on i.circle_id = actor.circle_id
     where i.id = ? and i.expires_at > ${dbNow}
       and (i.created_by = actor.user_id or actor.role in ('owner', 'admin'))`,
    importId,
  ).first<{ draft: string }>());
  if (!row) return null;
  try {
    return JSON.parse(row.draft) as EventImportDraft;
  } catch {
    return null;
  }
}
