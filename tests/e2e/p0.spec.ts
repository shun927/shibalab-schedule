import { draftUrl } from "../../app/lib/cli-draft";
import { createHash } from "node:crypto";
import { expect, test } from "@playwright/test";
import type { BrowserContext, Page } from "@playwright/test";
import { DateTime } from "luxon";
import { anotherCircle, circle, fixtureToken, foreign, owner, student } from "../support/database";
import { fixtureDomain, origin } from "../support/fixture-config";

async function signIn(context: BrowserContext, id: string) {
  await context.addCookies([{ url: origin, name: "shibalab-session", value: fixtureToken(id), httpOnly: true }]);
}

async function googleCallback(page: Page, id: string, domain: string) {
  const authorization = page.waitForRequest(request => request.url().startsWith("https://accounts.google.com/o/oauth2/v2/auth?"));
  await page.getByRole("button", { name: "Google でログイン" }).click();
  const { searchParams } = new URL((await authorization).url());
  const code = Buffer.from(JSON.stringify({ sub: `google-${id}`, nonce: searchParams.get("nonce"), domain,
    challenge: searchParams.get("code_challenge") })).toString("base64url");
  await page.goto(`${origin}/auth/google/callback?${new URLSearchParams({ code, state: searchParams.get("state")! })}`);
}

/** Opens the native confirmation from its trigger and chooses an action inside the open dialog. */
async function confirmInDialog(page: Page, trigger: string, action: string) {
  await page.getByRole("button", { name: trigger, exact: true }).first().click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: action, exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
}

/** Issues a new invite and waits until the share box shows that invite instead of the previous one. */
async function createInvite(page: Page) {
  const field = page.getByRole("textbox", { name: "招待リンク" });
  const previous = await field.count() ? await field.inputValue() : "";
  await page.getByRole("button", { name: "招待リンクを発行" }).click();
  await expect(field).toHaveValue(/\/invite\/[\w-]{43}$/);
  if (previous) await expect(field).not.toHaveValue(previous);
  const url = await field.inputValue();
  return { url, code: createHash("sha256").update(url.split("/invite/")[1]).digest("hex").slice(0, 12) };
}

test("starts Google OAuth from the native form and rejects a different callback state", async ({ page }) => {
  const health = await page.request.get("/healthz");
  expect(health.status()).toBe(200);
  expect(health.headers()["cache-control"]).toBe("private, no-store");
  expect(await health.json()).toEqual({ status: "ok" });
  await page.route("https://accounts.google.com/**", route => route.fulfill({ body: "Google OAuth test destination" }));
  await page.goto("/login");
  const authorization = page.waitForRequest(request => request.url().startsWith("https://accounts.google.com/o/oauth2/v2/auth?"), { timeout: 12_000 });
  await page.getByRole("button", { name: "Google でログイン" }).click();
  const url = new URL((await authorization).url());
  expect(url.searchParams.get("redirect_uri")).toBe(`${origin}/auth/google/callback`);
  expect(url.searchParams.get("code_challenge_method")).toBe("S256");
  expect(url.searchParams.get("hd")).toBe(fixtureDomain);
  expect(url.searchParams.get("state")).toHaveLength(43);
  expect(url.searchParams.get("nonce")).toHaveLength(64);
  await page.goto(`${origin}/auth/google/callback?code=fixture&state=invalid`);
  await expect(page.getByRole("alert")).toContainText("認証を完了できませんでした");
  await googleCallback(page, student, "personal.example");
  await expect(page.getByRole("alert")).toContainText("認証を完了できませんでした");
  expect((await page.context().cookies()).some(cookie => cookie.name === "shibalab-session")).toBe(false);
});

test("chooses a candidate date with the keyboard before setting a deadline", async ({ page }) => {
  await signIn(page.context(), owner);
  const now = DateTime.now().setZone("Asia/Tokyo");
  const first = now.plus({ days: 3 });
  const candidate = first.plus({ days: 1 });
  await page.setViewportSize({ width: 390, height: 800 });
  await page.goto(`/c/${circle}`);
  await expect(page.getByRole("link", { name: "今日", exact: true })).toHaveCount(0);
  await page.locator(".add-menu > summary").click();
  await page.getByRole("link", { name: /日程調整を作成/ }).click();
  await page.getByLabel("タイトル").fill("キーボードで選ぶ日程");
  await page.getByText("詳細設定（メモ・関連イベント・一括作成）", { exact: true }).click();
  await page.getByRole("button", { name: "手動で1件追加" }).click();

  const row = page.getByRole("group", { name: "候補 1", exact: true });
  const field = row.getByLabel("日付", { exact: true });
  await field.fill(first.toISODate()!);
  const openCalendar = row.getByRole("button", { name: /日付のカレンダーを開く/ });
  await openCalendar.click();
  const dialog = page.getByRole("dialog", { name: "日付を選択" });
  await expect(dialog.getByRole("button", { name: first.setLocale("ja-JP").toFormat("yyyy年M月d日 cccc") })).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Enter");
  await expect(field).toHaveValue(candidate.toISODate()!);
  await expect(openCalendar).toBeFocused();
  await openCalendar.click();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(openCalendar).toBeFocused();
  await row.getByLabel("開始時刻").fill("23:30");
  await row.getByLabel("終了時刻").fill("00:30");
  await row.getByText("終了日を変更").click();
  await row.getByLabel("終了日", { exact: true }).fill(candidate.plus({ days: 1 }).toISODate()!);
  const deadline = page.getByRole("group", { name: "回答締切の日時（日本時間）" });
  if (await deadline.isHidden()) await page.locator(".editor-dock").getByRole("button", { name: "変更" }).click();
  await deadline.getByLabel("日付", { exact: true }).fill(candidate.toISODate()!);
  await deadline.getByLabel("時刻", { exact: true }).fill("23:59");
  await page.getByRole("button", { name: "調整を作成" }).click();
  await expect(page.getByRole("alert")).toContainText("締切はすべての候補より前に設定してください");
  await page.getByRole("button", { name: "候補 1を編集" }).click();
  await expect(row.getByLabel("開始時刻")).toHaveValue("23:30");
  await expect(row.getByLabel("終了日", { exact: true })).toHaveValue(candidate.plus({ days: 1 }).toISODate()!);
  await deadline.getByLabel("日付", { exact: true }).fill(now.plus({ days: 1 }).toISODate()!);
  await page.getByRole("button", { name: "調整を作成" }).click();
  await expect(page.getByRole("heading", { name: "キーボードで選ぶ日程" })).toBeVisible();
  const vote = page.getByRole("radio", { name: "参加可" });
  await expect(page.locator(".vote-choice").filter({ has: vote })).toContainText("参加可");
  await vote.check();
  await expect(vote).toBeChecked();
});

test("approves an invited member and takes a 30-candidate guest poll through ICS", async ({ page, browser }) => {
  await signIn(page.context(), owner);
  const base = `/c/${circle}`;
  await page.goto(`${base}/members`);
  await page.getByRole("button", { name: "招待リンクを発行" }).click();
  const invite = await page.getByRole("textbox", { name: "招待リンク" }).inputValue();
  const invited = await browser.newContext();
  try {
    const memberPage = await invited.newPage();
    await memberPage.route("https://accounts.google.com/**", route => route.fulfill({ body: "Google OAuth test destination" }));
    await memberPage.goto(invite);
    await expect(memberPage.getByRole("heading", { name: "ログイン" })).toBeVisible();
    await googleCallback(memberPage, student, fixtureDomain);
    await expect(memberPage.getByRole("heading", { name: "招待を受ける" })).toBeVisible();
    await memberPage.getByRole("textbox", { name: "表示名" }).fill("学生テスター");
    await memberPage.getByRole("button", { name: "招待を受ける" }).click();
    await expect(memberPage.getByText("承認待ち")).toBeVisible();
    await page.reload();
    const member = page.getByRole("listitem").filter({ hasText: "学生テスター" });
    await member.getByRole("button", { name: "承認" }).click();
    await expect(member.getByText("メンバー · 有効")).toBeVisible();
    await memberPage.goto("/");
    await expect(memberPage.getByRole("heading", { name: "カレンダー" })).toBeVisible();
    await memberPage.goto(`${base}/settings`);
    await expect(memberPage.getByText("サークル管理")).toHaveCount(0);
    expect((await memberPage.request.get(`${base}/members`)).status()).toBe(403);
  } finally { await invited.close(); }

  const now = DateTime.now().setZone("Asia/Tokyo");
  const date = now.plus({ days: 3 }).toISODate()!;
  const nextDate = now.plus({ days: 4 }).toISODate()!;
  const deadline = now.plus({ days: 1 }).toFormat("yyyy-LL-dd'T'HH:mm");
  await page.goto(`${base}/events/new`);
  await page.getByLabel("タイトル").fill("学内展示");
  await page.getByLabel("会場").fill("第一展示室");
  await page.getByLabel("会期の開始", { exact: true }).fill(date);
  await page.getByLabel("会期の最終日", { exact: true }).fill(nextDate);
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await expect(page.getByRole("heading", { name: "学内展示" })).toBeVisible();
  const eventURL = page.url();
  await expect(page.getByRole("definition").filter({ hasText: /^0人$/ })).toBeVisible();
  const interest = page.getByRole("button", { name: "興味あり" });
  await interest.click();
  await expect(interest).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("status").filter({ hasText: "興味ありに追加しました。" })).toBeVisible();
  await expect(page.getByRole("definition").filter({ hasText: /^1人$/ })).toBeVisible();
  await page.goto(`${base}/events`);
  await expect(page.getByRole("link", { name: /学内展示/ })).toContainText("興味あり 1人");
  await page.goto(eventURL);
  await page.getByRole("link", { name: "訪問の日程を調整" }).click();
  await page.getByText("曜日・期間からまとめて作る", { exact: true }).click();
  await expect(page.getByLabel("期間の開始", { exact: true })).toHaveValue(date);
  await expect(page.getByLabel("期間の最終日", { exact: true })).toHaveValue(nextDate);
  await page.getByLabel("時間帯の終了").fill("14:00");
  await page.getByLabel("所要時間（分）").fill("30");
  await page.getByText("細かい条件（刻み幅・上限・除外日）", { exact: true }).click();
  await page.getByLabel("刻み幅（分）").fill("15");
  await page.getByLabel("候補数の上限").fill("30");
  await page.getByRole("button", { name: "候補一覧を作る" }).click();
  await expect(page.getByText("30件の候補を作成しました。")).toBeFocused();
  await expect(page.getByRole("heading", { name: "回答締切", exact: true })).toBeHidden();
  await page.locator(".editor-dock").getByRole("button", { name: "変更" }).click();
  await expect(page.getByRole("heading", { name: "回答締切", exact: true })).toBeFocused();
  await expect(page.locator(".candidate-row")).toHaveCount(30);
  const [deadlineDay, deadlineTime] = deadline.split("T");
  const cutoff = page.getByRole("group", { name: "回答締切の日時（日本時間）" });
  await cutoff.getByLabel("日付", { exact: true }).fill(deadlineDay);
  await cutoff.getByLabel("時刻", { exact: true }).fill(deadlineTime);
  await page.getByRole("button", { name: "調整を作成" }).click();
  await expect(page.getByRole("heading", { name: "候補の集計と自分の回答" })).toBeVisible();
  const pollURL = page.url();
  await page.getByRole("button", { name: "ゲスト用リンクを作る" }).click();
  const guestURL = await page.getByRole("textbox", { name: "ゲスト用の回答リンク" }).inputValue();
  const copy = page.getByRole("button", { name: "リンクをコピー" });
  await expect(copy).toBeFocused();
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await copy.click();
  await expect(page.getByRole("status").filter({ hasText: "リンクをコピーしました" })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(guestURL);

  const guest = await browser.newContext({
    viewport: { width: 320, height: 700 },
    timezoneId: "Pacific/Honolulu",
    colorScheme: "dark",
    userAgent: "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36 Line/14.9.0",
  });
  try {
    // Verify Discord/LINE crawlers receive OGP summary with noindex and no-store.
    for (const ua of ["Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)", "facebookexternalhit/1.1;line-poker/1.0"]) {
      const crawler = await guest.request.get(guestURL, { headers: { "User-Agent": ua } });
      expect(crawler.status()).toBe(200);
      expect(crawler.headers()["cache-control"]).toBe("private, no-store");
      expect(crawler.headers()["referrer-policy"]).toBe("no-referrer");
      const html = await crawler.text();
      expect(html).toContain('property="og:title" content="学内展示 の日程調整"');
      expect(html).toContain("ほか29件");
      expect(html).toContain('name="robots" content="noindex, nofollow"');
    }
    // The browser widget and Siteverify transport return Cloudflare's documented test values.
    await guest.route(/https:\/\/challenges\.cloudflare\.com\/turnstile\/v0\/api\.js\?render=explicit(?:&|$)/, route => route.fulfill({ contentType: "application/javascript", body: `
      window.turnstile = {
        ready() { throw new Error('Cloudflare rejects ready() on a script loaded with async'); },
        render(container, options) { options.callback('XXXX.DUMMY.TOKEN.XXXX'); return 'fixture-widget'; },
        remove() {},
      };
      const onload = new URL(document.currentScript.src).searchParams.get('onload');
      if (onload) window[onload]();
    ` }));
    const guestPage = await guest.newPage();
    await guestPage.goto(guestURL);
    await expect(guestPage.locator(".public-top .header-status-chip")).toHaveText("ゲスト");
    await expect(guestPage.locator(".guest-account-bar")).toContainText("登録不要で回答できます");
    await expect(guestPage.locator(".guest-account-bar").getByRole("link", { name: "ログイン" }))
      .toHaveAttribute("href", `/login?${new URLSearchParams({ next: new URL(guestURL).pathname })}`);
    const pollId = new URL(pollURL).pathname.split("/").pop()!;
    const guestHtml = await guestPage.content();
    expect(guestHtml).not.toContain(circle);
    expect(guestHtml).not.toContain(pollId);
    expect(await guestPage.locator('meta[property="og:title"]').getAttribute("content")).toBe("学内展示 の日程調整");
    const ogDesc = await guestPage.locator('meta[property="og:description"]').getAttribute("content");
    expect(ogDesc).toContain("ほか29件");
    expect(ogDesc).toContain("締切");
    // Even under dark OS preference in a mobile WebView UA, light-only styling must hold.
    const themeCheck = await guestPage.evaluate(() => ({
      colorScheme: getComputedStyle(document.documentElement).colorScheme,
      bodyBg: getComputedStyle(document.body).backgroundColor,
      bodyColor: getComputedStyle(document.body).color,
    }));
    expect(themeCheck.colorScheme).toContain("light");
    expect(themeCheck.bodyBg).toBe("rgb(255, 255, 255)");
    expect(themeCheck.bodyColor).toBe("rgb(22, 22, 21)");
    expect(await guestPage.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
    await expect(guestPage.locator("fieldset")).toHaveCount(30);
    await expect(guestPage.locator("h2 > time")).toHaveCount(2);
    await expect(guestPage.getByRole("status")).toHaveText("30件中0件入力");
    const send = guestPage.getByRole("button", { name: "回答する" });
    await expect(send).toBeInViewport();
    await guestPage.setViewportSize({ width: 390, height: 800 });
    const firstChoiceRows = await guestPage.locator("fieldset").first().locator("label").evaluateAll(labels =>
      labels.map(label => label.getBoundingClientRect().top));
    expect(new Set(firstChoiceRows).size).toBe(1);
    // Text enlargement (150%) at 390px must not introduce horizontal scrolling or hide submission.
    await guestPage.addStyleTag({ content: "html { font-size: 150% !important; }" });
    expect(await guestPage.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await expect(send).toBeInViewport();
    await guestPage.addStyleTag({ content: "html { font-size: 100% !important; }" });
    await guestPage.setViewportSize({ width: 320, height: 700 });
    const csrf = await guestPage.locator('input[name="csrf"]').inputValue();
    const crossSite = await guestPage.request.post(guestURL, { form: { csrf, name: "拒否テスト" },
      headers: { Origin: "https://other.example", "Sec-Fetch-Site": "cross-site" } });
    expect(crossSite.status()).toBe(403);
    const missingCsrf = await guestPage.request.post(guestURL, { form: { name: "拒否テスト" }, headers: { Origin: "null" } });
    expect(missingCsrf.status()).toBe(403);
    await guestPage.getByLabel("名前").fill("ゲスト一人目");
    await send.click();
    await expect(guestPage.getByRole("alert")).toContainText("候補を1件以上選んでください");
    await expect(guestPage.getByLabel("名前")).toHaveValue("ゲスト一人目");
    const first = guestPage.locator("fieldset").first();
    await expect(first.locator("legend")).toContainText("10:00");
    await expect(guestPage.locator('input[name="cf-turnstile-response"]')).toHaveValue("XXXX.DUMMY.TOKEN.XXXX");
    await first.getByRole("radio", { name: "参加可" }).focus();
    await guestPage.keyboard.press("Space");
    await expect(guestPage.getByRole("status")).toHaveText("30件中1件入力");
    const last = guestPage.locator("fieldset").last();
    const lastChoice = last.getByRole("radio", { name: "参加不可" });
    await lastChoice.focus();
    await expect(lastChoice).toBeInViewport();
    await guestPage.keyboard.press("Space");
    await expect(guestPage.getByRole("status")).toHaveText("30件中2件入力");
    await send.click();
    await expect(guestPage.getByRole("heading", { name: "回答を送信しました" })).toBeFocused();
    await expect(guestPage.getByText("30件中2件回答済み")).toBeVisible();
    await expect(guestPage.getByText("このブラウザから開き直すと締切まで変更できます。")).toBeVisible();
    await expect(guestPage.locator("fieldset")).toHaveCount(0);
    await guestPage.goto(guestURL);
    await expect(guestPage.getByRole("heading", { name: "回答済み" })).toBeVisible();
    await guestPage.getByRole("link", { name: "回答を編集" }).click();
    await expect(first.getByRole("radio", { name: "参加可" })).toBeChecked();
    await expect(guestPage.locator('input[name="cf-turnstile-response"]')).toHaveValue("XXXX.DUMMY.TOKEN.XXXX");
    await first.getByRole("radio", { name: "未定" }).check();
    await last.getByRole("radio", { name: "選択を解除" }).check();
    await expect(last.getByRole("radio", { name: "選択を解除" })).toBeChecked();
    await expect(guestPage.getByRole("status")).toHaveText("30件中1件入力");
    await guestPage.getByRole("button", { name: "回答を更新" }).click();
    await expect(guestPage.getByText("30件中1件回答済み")).toBeVisible();
    await guestPage.getByRole("link", { name: "回答を編集" }).click();
    await expect(first.getByRole("radio", { name: "未定" })).toBeChecked();
  } finally { await guest.close(); }

  // A signed-in active member opening /p/:token sees their logged-in status and a direct link to the member poll page.
  await page.goto(guestURL);
  await expect(page.locator(".public-top .header-status-chip.is-logged-in")).toContainText("ログイン中 · サークル管理者");
  const memberPollLink = page.getByRole("link", { name: "メンバー画面で回答" });
  await expect(memberPollLink).toBeVisible();
  await expect(memberPollLink).toHaveAttribute("href", new URL(pollURL).pathname);
  await memberPollLink.click();
  await expect(page).toHaveURL(pollURL);
  await expect(page.getByText("ゲスト回答 1人")).toBeVisible();
  await page.getByText("調整の管理", { exact: true }).click();
  await expect(page.getByRole("button", { name: "リンクを再発行" })).toBeVisible();
  await confirmInDialog(page, "回答を締め切る", "締め切る");
  await expect(page.getByText("受付終了", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "回答を締め切る" })).toHaveCount(0);
  await page.getByRole("link", { name: "候補を選んで確定" }).click();
  await confirmInDialog(page, "この候補で確定", "確定する");
  await expect(page).toHaveURL(/\/activities\/[\da-f-]{36}$/);
  await expect(page.getByRole("heading", { name: "学内展示" })).toBeVisible();
  const activityURL = page.url();
  await expect(page.getByRole("link", { name: "Google Calendar に追加" })).toHaveAttribute("href", /calendar\.google\.com/);
  const attendees = page.getByRole("region", { name: "出欠" });
  await expect(attendees.getByText("参加 0人", { exact: true })).toBeVisible();
  await expect(attendees.getByText("未回答 2人", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "参加", exact: true }).click();
  await expect(page.getByRole("button", { name: "参加", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("status").filter({ hasText: "出欠を保存しました。" })).toBeVisible();
  await expect(attendees.getByText("参加 1人", { exact: true })).toBeVisible();
  await expect(attendees.getByRole("definition").filter({ hasText: /^サークル管理者$/ })).toBeVisible();
  await expect(attendees.getByText("未回答 1人", { exact: true })).toBeVisible();
  await expect(attendees.getByRole("definition").filter({ hasText: /^学生テスター$/ })).toBeVisible();
  const download = await page.getByRole("link", { name: "ICS を出力" }).getAttribute("href");
  const response = await page.request.get(download!);
  expect(response.headers()["content-type"]).toContain("text/calendar");
  const originalCalendar = await response.text();
  expect(originalCalendar).toMatch(/UID:[a-f0-9-]+@127\.0\.0\.1[\s\S]*SUMMARY:学内展示/);
  const uid = originalCalendar.match(/^UID:[^\r\n]+/m)![0];
  await page.getByText("確定予定を変更・中止", { exact: true }).click();
  await page.getByRole("group", { name: "開始", exact: true }).getByLabel("時刻").fill("11:00");
  await page.getByRole("group", { name: "終了", exact: true }).getByLabel("時刻").fill("12:00");
  await page.getByRole("button", { name: "日時を変更" }).click();
  await expect(page.getByText("11:00〜12:00", { exact: false })).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: "日時を変更しました。" })).toBeVisible();
  // The event closes after nextDate, so a later day is rejected against the latest event window.
  const outside = now.plus({ days: 6 }).toISODate()!;
  await page.getByRole("group", { name: "開始", exact: true }).getByLabel("日付", { exact: true }).fill(outside);
  await page.getByRole("group", { name: "終了", exact: true }).getByLabel("日付", { exact: true }).fill(outside);
  await page.getByRole("button", { name: "日時を変更" }).click();
  await expect(page.getByRole("alert")).toContainText("会期、休館日、営業時間の範囲内");
  await expect(page.getByText("11:00〜12:00", { exact: false })).toBeVisible();
  const revised = await (await page.request.get(download!)).text();
  expect(revised).toContain(uid);
  expect(revised).toContain("SEQUENCE:1\r\n");
  await page.goto(`${base}?date=${date}&view=list`);
  await expect(page.getByText("確定予定", { exact: true }).last()).toBeVisible();
  await page.goto(pollURL);
  await page.getByText("調整の管理", { exact: true }).click();
  await confirmInDialog(page, "公開停止", "公開停止する");
  await expect(page.getByRole("button", { name: "公開停止", exact: true })).toHaveCount(0);
  expect((await page.request.get(guestURL)).status()).toBe(404);

  await page.goto(activityURL);
  await page.getByText("確定予定を変更・中止", { exact: true }).click();
  await page.getByRole("button", { name: "予定を中止", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "キャンセル" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByText("確定予定", { exact: true })).toBeVisible();
  await confirmInDialog(page, "予定を中止", "中止する");
  await expect(page.getByRole("status").filter({ hasText: "予定を中止しました。" })).toBeVisible();
  await expect(page.getByText("中止", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "予定を中止" })).toHaveCount(0);
  expect(await (await page.request.get(download!)).text()).toContain("STATUS:CANCELLED");
});

test("returns 404 for malformed and unknown identifiers inside a circle", async ({ page }) => {
  await signIn(page.context(), owner);
  for (const path of ["polls/not-a-uuid", "events/not-a-uuid", "activities/not-a-uuid",
    `activities/${crypto.randomUUID()}`, `events/${crypto.randomUUID()}`]) {
    expect((await page.request.get(`/c/${circle}/${path}`)).status(), path).toBe(404);
  }
  expect((await page.request.get(`/c/${anotherCircle}`)).status()).toBe(404);
});

test("handles pending members, revoked invites and unusable invite links", async ({ page, browser }) => {
  await signIn(page.context(), owner);
  await page.goto(`/c/${circle}/members`);
  const pending = await createInvite(page);
  const revoked = await createInvite(page);
  await page.locator("form").filter({ has: page.locator(`input[name="code"][value="${revoked.code}"]`) })
    .getByRole("button", { name: "失効" }).click();
  await expect(page.getByRole("status").filter({ hasText: "招待リンクを失効しました。" })).toBeVisible();
  await expect(page.locator(`input[name="code"][value="${revoked.code}"]`)).toHaveCount(0);

  const outsider = await browser.newContext();
  try {
    await signIn(outsider, foreign);
    const outsiderPage = await outsider.newPage();
    for (const unusable of [revoked.url, `${origin}/invite/${"A".repeat(43)}`]) {
      const response = await outsiderPage.goto(unusable);
      expect(response?.status()).toBe(404);
      await expect(outsiderPage.getByText("この招待リンクは利用できません。")).toBeVisible();
      await expect(outsiderPage.getByRole("textbox", { name: "表示名" })).toHaveCount(0);
    }
    await outsiderPage.goto(pending.url);
    await outsiderPage.getByRole("textbox", { name: "表示名" }).fill("外部テスター");
    await outsiderPage.getByRole("button", { name: "招待を受ける" }).click();
    await expect(outsiderPage).toHaveURL(`${origin}/c/${anotherCircle}`);
    expect((await outsiderPage.request.get(`/c/${circle}`)).status()).toBe(404);

    await page.reload();
    const member = page.getByRole("listitem").filter({ hasText: "外部テスター" });
    await expect(member.getByText("メンバー · 承認待ち")).toBeVisible();
    await expect(member.getByRole("button", { name: "承認" })).toBeVisible();
    await member.getByRole("button", { name: "利用停止", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "外部テスターさんの利用を停止しますか？" });
    await expect(dialog.getByRole("button", { name: "キャンセル" })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(member.getByRole("button", { name: "利用停止", exact: true })).toBeFocused();
    await expect(member.getByText("メンバー · 承認待ち")).toBeVisible();
    await member.getByRole("button", { name: "利用停止", exact: true }).click();
    await dialog.getByRole("button", { name: "利用停止する" }).click();
    await expect(member.getByText("メンバー · 利用停止中")).toBeVisible();
    await expect(page.getByRole("status").filter({ hasText: "利用を停止しました。" })).toBeVisible();

    // The used invite now belongs to an existing membership, so it returns home without showing the form.
    await outsiderPage.goto(pending.url);
    await expect(outsiderPage).toHaveURL(`${origin}/c/${anotherCircle}`);
    expect((await outsiderPage.request.get(`/c/${circle}`)).status()).toBe(404);
  } finally { await outsider.close(); }
});

test("returns to a deep link after login and revokes the session on logout", async ({ browser }) => {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.route("https://accounts.google.com/**", route => route.fulfill({ body: "Google OAuth test destination" }));
    const deepLink = `/c/${circle}/events?back=${encodeURIComponent(`/c/${circle}?view=list`)}`;
    await page.goto(deepLink);
    await expect(page.getByRole("heading", { name: "ログイン" })).toBeVisible();
    expect(new URL(page.url()).searchParams.get("next")).toBe(deepLink);
    // A failed login attempt must preserve the deep link and explain how to recover in external browsers.
    await googleCallback(page, owner, "personal.example");
    await expect(page.getByRole("alert")).toContainText("外部ブラウザ");
    expect(new URL(page.url()).searchParams.get("next")).toBe(deepLink);
    await googleCallback(page, owner, fixtureDomain);
    await expect(page).toHaveURL(`${origin}${deepLink}`);
    await expect(page.getByRole("heading", { name: "イベント", exact: true })).toBeVisible();

    for (const unsafe of ["//evil.example/c/x", `/c/${circle}/../../evil`, "https://evil.example/", `/c/${circle}\\evil`]) {
      await page.goto(`/login?${new URLSearchParams({ next: unsafe })}`);
      expect(new URL(page.url()).origin).toBe(origin);
      expect(new URL(page.url()).pathname).toBe(`/c/${circle}`);
    }

    const session = (await context.cookies()).find(cookie => cookie.name === "shibalab-session")!;
    expect(session.value).toHaveLength(43);
    await page.goto(`/c/${circle}/settings`);
    await page.getByRole("button", { name: "ログアウト" }).click();
    await expect(page.getByRole("heading", { name: "ログイン" })).toBeVisible();
    expect((await context.cookies()).some(cookie => cookie.name === "shibalab-session")).toBe(false);

    // Replaying the old cookie must fail: logout deleted the server session, not only the cookie.
    const replay = await browser.newContext();
    try {
      await replay.addCookies([{ url: origin, name: "shibalab-session", value: session.value, httpOnly: true }]);
      const response = await replay.request.get(`/c/${circle}`, { maxRedirects: 0 });
      expect(response.status()).toBe(302);
      expect(response.headers().location).toMatch(/^\/login\?next=/);
    } finally { await replay.close(); }
  } finally { await context.close(); }
});

test("renders desktop month calendar in JST without off-by-one dates and keeps filters synced", async ({ page }) => {
  await signIn(page.context(), owner);
  await page.setViewportSize({ width: 1280, height: 800 });
  const initialDay = "2026-12-10";
  const targetDay = "2026-12-15";
  const keyboardDay = "2026-12-16";
  const labelFor = (iso: string) => DateTime.fromISO(iso, { zone: "Asia/Tokyo", locale: "ja-JP" }).toFormat("yyyy年M月d日 (ccc)");
  const cspErrors: string[] = [];
  page.on("console", message => {
    if (message.type() === "error" && message.text().includes("Content Security Policy")) cspErrors.push(message.text());
  });

  // Create 4 events on targetDay so FullCalendar renders the "+N件" popover (dayMaxEvents=3).
  for (const title of ["展示テスト1", "展示テスト2", "展示テスト3", "展示テスト4"]) {
    await page.goto(`/c/${circle}/events/new?date=${targetDay}`);
    await page.getByLabel("タイトル").fill(title);
    await page.getByRole("button", { name: "保存", exact: true }).click();
    await expect(page.getByRole("heading", { name: title })).toBeVisible();
  }

  await page.goto(`/c/${circle}?date=${initialDay}`);
  await expect(page.locator(".fc")).toBeVisible();
  await expect(page.locator(".fc a a")).toHaveCount(0);
  const initialLink = page.getByRole("link", { name: labelFor(initialDay), exact: true });
  await expect(initialLink).toHaveAttribute("aria-current", "date");

  // Open the "+N件" popover, verify close icon renders without CSP errors, and ensure closing does not navigate to targetDay.
  const moreLink = page.locator(`.fc-daygrid-day[data-date="${targetDay}"] .fc-more-link`);
  await expect(moreLink).toBeVisible();
  await moreLink.click();
  const popover = page.locator(".fc-popover");
  await expect(popover).toBeVisible();
  // The popover lists only the entry the link hid, without the selected-date marker from the cell.
  const hiddenCount = Number((await moreLink.textContent())?.match(/\d+/)?.[0]);
  await expect(popover.locator(".fc-event:visible")).toHaveCount(hiddenCount);
  await expect(popover.locator(".fc-more-popover-misc")).toBeHidden();
  const calendarBox = await page.locator(".fc").boundingBox();
  const popoverBox = await popover.boundingBox();
  expect(popoverBox!.x + popoverBox!.width).toBeLessThanOrEqual(calendarBox!.x + calendarBox!.width + 1);
  const closeButton = popover.locator(".fc-popover-close");
  await expect(closeButton).toBeVisible();
  const closeBox = await closeButton.boundingBox();
  expect(closeBox?.width).toBeGreaterThan(0);
  expect(closeBox?.height).toBeGreaterThan(0);
  await closeButton.click();
  await expect(popover).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`date=${initialDay}`));

  // Escape also closes the popover.
  await moreLink.click();
  await expect(popover).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(popover).toHaveCount(0);

  const targetLink = page.getByRole("link", { name: labelFor(targetDay), exact: true });
  await targetLink.click();
  await expect(page).toHaveURL(new RegExp(`date=${targetDay}`));
  await expect(page.getByRole("link", { name: labelFor(targetDay), exact: true })).toHaveAttribute("aria-current", "date");

  const keyboardLink = page.getByRole("link", { name: labelFor(keyboardDay), exact: true });
  await keyboardLink.focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new RegExp(`date=${keyboardDay}`));
  await expect(page.getByRole("link", { name: labelFor(keyboardDay), exact: true })).toHaveAttribute("aria-current", "date");

  const deadlineFilter = page.getByRole("checkbox", { name: "締切" });
  await deadlineFilter.uncheck();
  await expect(page).toHaveURL(/filter=1/);
  await expect(deadlineFilter).not.toBeChecked();
  await page.getByRole("link", { name: "カレンダー", exact: true }).click();
  await expect(deadlineFilter).toBeChecked();
  expect(cspErrors).toEqual([]);
});

test("signs in with local dev login in development and enforces CSRF", async ({ browser }) => {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.goto("/login");
    const csrf = await page.locator('input[name="csrf"]').first().inputValue();
    const crossSite = await page.request.post("/login", {
      form: { csrf, intent: "dev", next: "/" },
      headers: { Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" },
    });
    expect(crossSite.status()).toBe(403);

    await page.getByRole("button", { name: "開発用ログイン（ローカル専用）" }).click();
    await expect(page).toHaveURL(`${origin}/c/00000000-0000-4000-8000-00000000d001`);
    await expect(page.getByText("ShibaLab（ローカル）")).toBeVisible();
    await expect(page.getByRole("heading", { name: "カレンダー" })).toBeVisible();

    await page.goto("/c/00000000-0000-4000-8000-00000000d001/settings");
    await page.getByRole("button", { name: "ログアウト" }).click();
    await expect(page.getByRole("heading", { name: "ログイン" })).toBeVisible();
    expect((await context.cookies()).some(cookie => cookie.name === "shibalab-session")).toBe(false);
  } finally { await context.close(); }
});

test("uses the unified add menu, minimal event form, and calendar multi-pick poll creation", async ({ page }) => {
  await signIn(page.context(), owner);
  const now = DateTime.now().setZone("Asia/Tokyo");
  const day1 = now.plus({ days: 4 });
  const day2 = day1.plus({ days: 1 });
  const iso1 = day1.toISODate()!;
  const iso2 = day2.toISODate()!;

  // Calendar add menu carries the selected date into the minimal event form.
  await page.goto(`/c/${circle}?date=${iso1}`);
  await page.locator(".add-menu > summary").click();
  await page.getByRole("link", { name: /イベントを登録/ }).click();
  await expect(page.getByLabel("会期の開始", { exact: true })).toHaveValue(iso1);
  await expect(page.getByLabel("会期の最終日", { exact: true })).toHaveValue(iso1);
  await expect(page.getByLabel("開場時刻")).toBeHidden();
  await page.getByLabel("会期の開始", { exact: true }).fill(iso2);
  await expect(page.getByLabel("会期の最終日", { exact: true })).toHaveValue(iso2);
  await page.getByLabel("タイトル").fill("ワンタップ確認イベント");
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await expect(page.getByRole("heading", { name: "ワンタップ確認イベント" })).toBeVisible();

  // 1-tap instant calendar add + auto-suggested deadline creates a poll without typing times or pressing an extra add button.
  await page.goto(`/c/${circle}?date=${iso1}`);
  await page.locator(".add-menu > summary").click();
  await page.getByRole("link", { name: /日程調整を作成/ }).click();
  await page.getByLabel("タイトル").fill("複数日タップの調整");
  const day1Label = day1.setLocale("ja-JP").toFormat("M月d日 (ccc)");
  const day2Label = day2.setLocale("ja-JP").toFormat("M月d日 (ccc)");
  await page.getByRole("button", { name: "午後", exact: true }).click();
  const day1Btn = page.getByRole("button", { name: new RegExp(`^${day1Label.replace(/[()]/g, "\\$&")}`) });
  await day1Btn.click();
  await expect(day1Btn).toHaveAttribute("aria-pressed", "true");
  if (day2.month !== day1.month) {
    await page.locator(".multi-date-header").getByRole("button", { name: "次の月" }).click();
  }
  const day2Btn = page.getByRole("button", { name: new RegExp(`^${day2Label.replace(/[()]/g, "\\$&")}`) });
  await day2Btn.click();
  await expect(day2Btn).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".slot-item")).toHaveCount(2);
  await expect(page.locator(".dock-deadline")).not.toContainText("未設定");
  await page.getByRole("button", { name: "調整を作成" }).click();
  await expect(page.getByRole("heading", { name: "複数日タップの調整" })).toBeVisible();
  await expect(page.locator("#poll-results .poll-slot-card")).toHaveCount(2);

  // Edit existing poll shows saved candidates at the top with undo support.
  await page.getByRole("link", { name: "候補を編集" }).click();
  await expect(page.getByRole("heading", { name: "候補を編集" })).toBeVisible();
  await expect(page.locator(".slot-item")).toHaveCount(2);
  await page.getByRole("button", { name: "候補 1を削除" }).click();
  await expect(page.getByRole("button", { name: "元に戻す" })).toBeVisible();
  await page.getByRole("button", { name: "元に戻す" }).click();
  await expect(page.locator(".slot-item")).toHaveCount(2);

  // Mobile layout regressions: topbar status, single-row bottom tab bar, day panel visible without scroll, and no overflow.
  await page.setViewportSize({ width: 390, height: 800 });
  await page.goto(`/c/${circle}?date=${iso1}`);
  const mobileTopbar = page.locator(".mobile-topbar");
  await expect(mobileTopbar).toBeVisible();
  await expect(mobileTopbar.getByRole("link", { name: /ログイン中：サークル管理者/ })).toContainText("サークル管理者");
  await expect(page.locator(".sidebar nav a")).toHaveCount(4);
  await expect(mobileTopbar.getByRole("link", { name: "改善提案" })).toBeVisible();
  const navTops = await page.locator(".sidebar nav a:visible").evaluateAll(links =>
    links.map(link => Math.round(link.getBoundingClientRect().top)));
  expect(new Set(navTops).size).toBe(1);
  await expect(page.locator(".day-panel h2")).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.setViewportSize({ width: 320, height: 700 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  await page.setViewportSize({ width: 390, height: 800 });

  await page.goto(`/c/${circle}/polls/new?date=${iso1}`);
  await page.getByText("詳細設定（メモ・関連イベント・一括作成）", { exact: true }).click();
  await page.getByRole("button", { name: "手動で1件追加" }).click();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  const overflow = await page.evaluate(() => {
    const form = document.querySelector("form")!;
    const formRight = form.getBoundingClientRect().right;
    return [...form.querySelectorAll("input")].filter(el => el.type !== "hidden")
      .some(el => el.getBoundingClientRect().right > formRight + 1);
  });
  expect(overflow).toBe(false);
});

test("supports P1 natural-language slot generation, safe URL import fallback, and calendar settings UI", async ({ page }) => {
  await signIn(page.context(), owner);

  // 1. Natural-language slot input generates candidates in 1 tap with a deterministic summary
  await page.goto(`/c/${circle}/polls/new`);
  await page.getByText("詳細設定（メモ・関連イベント・一括作成）", { exact: true }).click();
  await page.getByText("曜日・期間からまとめて作る", { exact: true }).click();
  await page.getByLabel("文章で指定").fill("来週の平日夕方に2時間ずつ");
  await page.getByRole("button", { name: "条件に反映" }).click();
  await expect(page.locator(".slot-text-summary")).toContainText("平日");
  await expect(page.locator(".slot-text-summary")).toContainText("18:00〜21:00（夕方）");
  await expect(page.locator(".slot-item")).toHaveCount(5);

  // 2. Event URL import rejects blocked/non-HTTPS URLs safely while keeping manual fields editable
  await page.goto(`/c/${circle}/events/new`);
  await page.getByLabel("出典 URL").fill("http://127.0.0.1/secret");
  await page.getByRole("button", { name: "読み込む" }).click();
  await expect(page.getByRole("alert")).toContainText("手入力で登録できます");
  await expect(page.getByLabel("出典 URL")).toHaveValue("http://127.0.0.1/secret");

  // 3. Settings renders Google Calendar section cleanly without horizontal overflow at 320px
  await page.setViewportSize({ width: 320, height: 700 });
  await page.goto(`/c/${circle}/settings`);
  await expect(page.getByRole("heading", { name: "Google カレンダー" })).toBeVisible();
  await expect(page.getByText("予定名は読み取りません")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
});

test("keeps deadlines visible alongside two long CLI drafts and short events", async ({ page }) => {
  await signIn(page.context(), owner);
  await page.setViewportSize({ width: 1280, height: 800 });
  const base = origin + "/c/" + circle;
  for (const title of ["長期展A", "長期展B", "単日展A", "単日展B", "単日展C", "春の展示", "講評会"]) {
    const long = title.startsWith("長期");
    const start = title === "春の展示" ? "2027-04-06" : title === "講評会" ? "2027-04-07" : "2027-04-12";
    await page.goto(draftUrl(base, { title, start,
      end: long ? "2027-05-13" : title === "春の展示" ? "2027-04-08" : start, deadline: title === "長期展A" ? "2027-04-12T18:00" : undefined }));
    await expect(page.getByLabel("タイトル")).toHaveValue(title);
    if (title === "長期展A") {
      await expect(page.locator('[name="deadline_time"]')).toHaveValue("18:00");
    }
    await page.getByRole("button", { name: "保存", exact: true }).click();
    await expect(page.getByRole("heading", { name: title })).toBeVisible();
  }
  await page.goto(base + "?date=2027-04-12");
  await expect(page.locator(".month-periods a")).toHaveCount(2);
  await expect(page.getByRole("link", { name: "締切：長期展A", exact: true })).toBeVisible();
  const range = page.locator(".fc .spans-days.fc-event-start.fc-event-end");
  await expect(range.locator(".month-entry-name")).toHaveText("春の展示");
  await expect(range.locator(".range-full")).toBeHidden();
  await expect(range).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(range).toHaveCSS("border-left-width", "0px");
  await expect(page.locator(".fc .cal-deadline .legend-dot")).toBeVisible();
  await expect(page.locator(".day-panel .row-link").first()).toHaveCSS("border-left-width", "0px");
  await expect(page.locator(".fc .fc-more-link")).toBeVisible();
  await expect(page.locator(".day-panel li")).toHaveCount(6);
  await page.setViewportSize({ width: 390, height: 800 });
  await expect(page.locator(".native-month")).toBeVisible();
  await expect(page.locator(".month-periods")).not.toHaveAttribute("open");
  await expect(page.locator(".day-dots .cal-event")).toHaveCount(4);
  await expect(page.locator(".day-panel li")).toHaveCount(6);
  await page.locator(".month-periods summary").click();
  await expect(page.locator(".month-periods a").first()).toBeVisible();
});

test("opens the feedback form from mobile settings and shows a receipt", async ({ page }) => {
  await signIn(page.context(), owner);
  await page.setViewportSize({ width: 320, height: 680 });
  await page.goto("/c/" + circle + "/settings");
  await expect(page.getByRole("link", { name: /改善提案・不具合/ })).toBeVisible();
  const shortcut = page.locator(".mobile-topbar .feedback-link");
  await expect(shortcut.getByText("改善提案")).toBeVisible();
  expect((await shortcut.boundingBox())?.height).toBeGreaterThanOrEqual(44);
  await shortcut.click();
  const body = page.getByRole("textbox");
  await body.fill("締切が見やすくなった");
  await page.getByRole("button", { name: "送信する" }).click();
  await expect(page.getByText("管理者に送信しました。ありがとうございます。")).toBeVisible();
  await expect(body).toHaveValue("");
  await expect(page.getByText("締切が見やすくなった")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
});

test("groups connected settings, saves both preferences and keeps administration out of navigation", async ({ page }) => {
  await signIn(page.context(), foreign);
  await page.goto("/c/" + anotherCircle + "/settings");
  await expect(page.locator("nav a[href$='/members']")).toHaveCount(0);
  await expect(page.getByText("接続中", { exact: true })).toBeVisible();
  for (const width of [1280, 390, 320]) {
    await page.setViewportSize({ width, height: 780 });
    const current = page.locator('.sidebar nav a[aria-current="page"]');
    expect(await current.evaluate(el => getComputedStyle(el, "::before").backgroundColor)).toBe("rgb(200, 30, 40)");
    await expect(page.getByRole("link", { name: "改善提案", exact: true }).getByText("改善提案")).toBeVisible();
    await expect(page.locator(".permission-state svg")).toHaveCount(3);
    await expect(page.locator(".brand:visible span")).toHaveText("ShibaLab Schedule");
    await expect(page.locator(".brand:visible span")).toHaveCSS("font-weight", "700");
    await expect(page.locator(".sync-options input").first()).toHaveCSS("opacity", "1");
    const rows = await page.locator(".sync-options label").evaluateAll(labels =>
      labels.map(label => label.getBoundingClientRect().top));
    expect(rows).toHaveLength(3);
    expect(new Set(rows).size).toBe(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  }
  const share = page.getByRole("checkbox", { name: /空き人数/ });
  const going = page.getByRole("radio", { name: "参加のみ" });
  await share.check();
  await going.check();
  await page.getByRole("button", { name: "連携設定を保存" }).click();
  await expect(page.getByText("Google カレンダーの設定を保存しました。")).toBeVisible();
  await page.reload();
  await expect(share).toBeChecked();
  await expect(going).toBeChecked();
  await share.uncheck();
  await page.getByRole("button", { name: "連携設定を保存" }).click();
  await expect(page.getByText("Google カレンダーの設定を保存しました。")).toBeVisible();
  await page.reload();
  await expect(share).not.toBeChecked();
  await page.getByText("サークル管理", { exact: true }).click();
  await page.getByRole("link", { name: /招待・承認/ }).click();
  await expect(page).toHaveURL(/\/members$/);
});

test("keeps the confirmed time visible on a crowded day and restores hidden types", async ({ page }) => {
  await signIn(page.context(), foreign);
  await page.setViewportSize({ width: 1366, height: 900 });
  await page.goto("/c/" + anotherCircle + "?date=2027-04-12");
  const cell = page.locator('.fc-daygrid-day[data-date="2027-04-12"]');
  await expect(cell.locator(".fc-event:visible").first()).toContainText("12:00");
  await expect(cell.locator(".fc-event.cal-deadline:visible")).toHaveCount(2);
  await expect(page.locator(".day-panel h3")).toHaveText(["予定・締切4件", "イベント・会期3件"]);
  await expect(page.locator(".day-panel .entry-time").last()).toHaveText("4/12 〜 4/14");
  const continuation = page.locator(".fc .spans-days:visible").first();
  await expect(continuation.locator(".range-edge")).toHaveText("4/12〜");
  await expect(continuation).toHaveAttribute("title", /4\/12〜4\/14/);
  await page.getByRole("checkbox", { name: "締切" }).uncheck();
  await expect(page.getByText("締切を非表示中")).toBeVisible();
  await expect(page.locator(".day-panel .row-link.cal-deadline")).toHaveCount(0);
  await page.setViewportSize({ width: 320, height: 700 });
  await page.getByRole("link", { name: "すべて表示" }).click();
  await expect(page.locator(".day-panel .row-link.cal-deadline")).toHaveCount(3);
  await expect(page.locator(".filter-summary")).toHaveCount(0);
  await page.getByRole("button", { name: "絞り込み" }).click();
  await expect(page.getByRole("checkbox", { name: "締切" })).toBeChecked();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
});
