import { describe, expect, it } from "vitest";
import { extractEventDraft, isPrivateOrReservedIp, validateImportUrl } from "../../app/lib/event-import.server";

describe("URL import SSRF defenses", () => {
  it("accepts normal public HTTPS URLs when allowlist is empty", () => {
    const res = validateImportUrl("https://www.mot-art-museum.jp/exhibitions/sample/", {
      appOrigin: "https://shibalab-schedule-staging.sk42.workers.dev",
    });
    expect(res.ok).toBe(true);
  });

  it("rejects non-HTTPS, credentials, custom ports, IPs, local domains, and own origin", () => {
    const blocked = [
      "http://example.com/event",
      "https://user:pass@example.com/event",
      "https://example.com:8443/event",
      "https://127.0.0.1/admin",
      "https://169.254.169.254/latest/meta-data/",
      "https://[::1]/",
      "https://localhost/secret",
      "https://printer.local/info",
      "https://api.internal/v1",
      "https://other.workers.dev/x",
      "https://shibalab-schedule-staging.sk42.workers.dev/healthz",
    ];
    for (const url of blocked) {
      expect(validateImportUrl(url, { appOrigin: "https://shibalab-schedule-staging.sk42.workers.dev" }).ok, url).toBe(false);
    }
  });

  it("enforces optional allowlist when configured", () => {
    expect(validateImportUrl("https://www.tokyoartbeat.com/events/-/123", { allowlist: ["www.tokyoartbeat.com"] }).ok).toBe(true);
    expect(validateImportUrl("https://evil.example.com/events", { allowlist: ["www.tokyoartbeat.com"] }).ok).toBe(false);
  });

  it("identifies private and reserved IPv4/IPv6 addresses", () => {
    expect(isPrivateOrReservedIp("10.0.0.1")).toBe(true);
    expect(isPrivateOrReservedIp("172.16.5.2")).toBe(true);
    expect(isPrivateOrReservedIp("192.168.1.1")).toBe(true);
    expect(isPrivateOrReservedIp("169.254.169.254")).toBe(true);
    expect(isPrivateOrReservedIp("100.64.0.1")).toBe(true);
    expect(isPrivateOrReservedIp("::1")).toBe(true);
    expect(isPrivateOrReservedIp("fc00::1")).toBe(true);
    expect(isPrivateOrReservedIp("::ffff:127.0.0.1")).toBe(true);
    expect(isPrivateOrReservedIp("93.184.216.34")).toBe(false);
    expect(isPrivateOrReservedIp("2606:2800:220:1:248:1893:25c8:1946")).toBe(false);
  });
});

describe("extractEventDraft", () => {
  it("extracts JSON-LD and Japanese page text deterministically without calling AI", async () => {
    const html = `<!doctype html><html lang="ja"><head>
      <title>現代アート展 | テスト美術館</title>
      <script type="application/ld+json">
        {"@context":"https://schema.org","@type":"ExhibitionEvent","name":"現代アート展 2026","startDate":"2026-12-15","endDate":"2027-02-20","location":{"@type":"Place","name":"東京都現代美術館"}}
      </script>
    </head><body><main>
      <h1>現代アート展 2026</h1>
      <p>開館時間：10:00〜18:00（入場は閉館の30分前まで）</p>
      <p>休館日：毎週月曜日（祝日の場合は翌平日）</p>
      <p>観覧料：一般 1,800円 / 大学生 1,200円</p>
      <p>日時指定予約を推奨しています。</p>
    </main></body></html>`;
    const fetcher = (async () => new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8" } })) as typeof fetch;

    const draft = await extractEventDraft({}, "https://www.mot-art-museum.jp/exhibitions/test/", {
      fetcher,
      skipDnsCheck: true,
      nowMs: Date.parse("2026-12-10T08:00:00Z"),
    });
    expect(draft.aiUsed).toBe(false);
    expect(draft.fields).toMatchObject({
      title: "現代アート展 2026",
      venue: "東京都現代美術館",
      starts_on: "2026-12-15",
      ends_on: "2027-02-20",
      opens_at: "10:00",
      closes_at: "18:00",
      closed_weekdays: [1],
      price: "一般 1,800円 / 大学生 1,200円",
    });
    expect(draft.methodByField.title).toBe("cited");
    expect(draft.methodByField.starts_on).toBe("cited");
    expect(draft.methodByField.price).toBe("cited");
  });

  it("blocks redirects pointing to private or local hosts", async () => {
    const fetcher = (async () => new Response(null, { status: 302, headers: { Location: "https://127.0.0.1/secret" } })) as typeof fetch;
    await expect(extractEventDraft({}, "https://example.org/exhibition", { fetcher, skipDnsCheck: true })).rejects.toThrow("import_blocked");
  });

  it("uses AI only for missing fields and refuses inferred prices", async () => {
    const html = `<!doctype html><html lang="ja"><head><title>秘密のギャラリー展</title></head>
      <body><main><p>新しい空間表現の展示を行います。会期は十二月中旬から二週間、渋谷のスタジオにて開催。</p></main></body></html>`;
    const fetcher = (async () => new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8" } })) as typeof fetch;
    const mockAi = {
      run: async () => ({
        response: JSON.stringify({
          title: null,
          kind: "exhibition",
          venue: "渋谷のスタジオ",
          starts_on: "2026-12-15",
          ends_on: "2026-12-28",
          opens_at: null,
          closes_at: null,
          closed_weekdays: null,
          hours: null,
          closed_days: null,
          price: "2,000円",
          reservation: null,
          evidence: {
            title: null,
            venue: "渋谷のスタジオにて開催",
            period: "2026-12-15",
            hours: null,
            closed_days: null,
            price: "推測料金",
            reservation: null,
          },
        }),
      }),
    } as unknown as Ai;

    const draft = await extractEventDraft({ AI: mockAi }, "https://example.org/gallery", {
      fetcher,
      skipDnsCheck: true,
      nowMs: Date.parse("2026-12-10T08:00:00Z"),
    });
    expect(draft.aiUsed).toBe(true);
    expect(draft.fields.venue).toBe("渋谷のスタジオ");
    expect(draft.methodByField.venue).toBe("cited");
    expect(draft.fields.starts_on).toBe("2026-12-15");
    expect(draft.methodByField.starts_on).toBe("inferred");
    // Unverified AI price must NOT be auto-filled
    expect(draft.fields.price).toBe("");
    expect(draft.methodByField.price).toBe("missing");
  });
});
