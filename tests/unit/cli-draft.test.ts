import { describe, expect, it } from "vitest";
import { draftUrl, parseDraft } from "../../app/lib/cli-draft";

const base = "https://example.com/c/lab";
const fields = { title: "展示 #1 & 2", start: "2028-02-29", deadline: "2028-02-28T17:30" };

describe("CLI event drafts", () => {
  it("keeps the payload in the fragment and removes calendar filters", () => {
    const url = new URL(draftUrl(base + "?date=2028-02-20", fields));
    expect(url.origin + url.pathname + url.search).toBe(base + "/events/new");
    expect(parseDraft(url.hash)).toEqual(fields);
    expect(parseDraft("#draft=invalid")).toBeNull();
    expect(parseDraft("#other")).toBeUndefined();
  });

  it("rejects invalid dates, hours, extra fields and insecure destinations", () => {
    for (const patch of [{ start: "2027-02-29" }, { end: "2028-02-28" }, { open: "09:00" },
      { open: "17:00", close: "12:00" }, { deadline: "2028-02-28T12:00Z" }, { save: true }]) {
      expect(() => draftUrl(base, { ...fields, ...patch })).toThrow();
    }
    expect(() => draftUrl("http://example.com/c/lab", fields)).toThrow();
  });
});
