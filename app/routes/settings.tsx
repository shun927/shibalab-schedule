import { Check, CircleAlert } from "lucide-react";
import { data, Link } from "react-router";
import { z } from "zod";
import type { Route } from "./+types/settings";
import { ConfirmDialog, Feedback, PageTitle, StatusMessage } from "../components/common";
import { Form } from "../components/form";
import { membership } from "../lib/access.server";
import {
  calendarOAuthConfigured,
  disconnectCalendarConnection,
  getCalendarConnectionSummary,
  isInAppWebView,
  updateCalendarSettings,
} from "../lib/google-calendar.server";
import { actionError, readForm } from "../lib/request.server";
import { formatInstant } from "../lib/schedule";

export async function loader({ context, params, request }: Route.LoaderArgs) {
  const { state, circle, actor } = await membership(context, params.circleId);
  const connection = await getCalendarConnectionSummary(state.env.DB, actor, circle.id);
  const query = new URL(request.url).searchParams;
  const calendarParam = query.get("calendar");
  const calendarBanner = calendarParam === "connected"
    ? "Google カレンダーを接続しました。"
    : calendarParam === "cancelled"
      ? "Google カレンダーの接続をキャンセルしました。"
      : calendarParam === "denied"
        ? "必要なカレンダー権限が許可されなかったため接続を完了できませんでした。許可にチェックを入れて再度お試しください。"
        : calendarParam === "error"
          ? "Google カレンダーを接続できませんでした。しばらくしてから再度お試しください。"
          : undefined;
  return {
    circle,
    connection,
    calendarConfigured: calendarOAuthConfigured(state.env),
    inAppBrowser: isInAppWebView(request.headers.get("User-Agent")),
    calendarBanner,
    calendarBannerIsError: calendarParam === "error" || calendarParam === "denied",
  };
}

export async function action({ context, params }: Route.ActionArgs) {
  const { state, circle, actor } = await membership(context, params.circleId);
  const form = await readForm(state);
  try {
    const intent = z.enum(["calendar_prefs", "calendar_disconnect"]).parse(form.get("intent"));
    if (intent === "calendar_prefs") {
      const modeRaw = form.get("sync_mode");
      const syncMode = modeRaw !== null ? z.enum(["off", "not_declined", "going"]).parse(modeRaw) : undefined;
      const shareRaw = form.getAll("share_availability");
      const shareAvailability = shareRaw.length ? shareRaw.includes("1") : undefined;
      await updateCalendarSettings(state.env.DB, actor, circle.id, { syncMode, shareAvailability });
      return data({ saved: "Google カレンダーの設定を保存しました。", error: undefined });
    }
    const deleteCalendar = form.get("delete_calendar") === "1";
    await disconnectCalendarConnection(state.env, actor, circle.id, deleteCalendar);
    return data({ saved: "Google カレンダーの接続を解除しました。", error: undefined });
  } catch (error) {
    return actionError(error);
  }
}

function ConnectionState({ active, reauth, children }: { active: boolean; reauth: boolean; children: string }) {
  return <span className="permission-state" data-reauth={reauth || undefined}>
    {reauth ? <CircleAlert size={15} aria-hidden="true" /> : active && <Check size={15} aria-hidden="true" />}
    {children}
  </span>;
}

export default function Settings({ loaderData, actionData }: Route.ComponentProps) {
  const { circle, connection, calendarConfigured, inAppBrowser, calendarBanner, calendarBannerIsError } = loaderData;
  const savedMessage = actionData && "saved" in actionData ? actionData.saved : (!calendarBannerIsError ? calendarBanner : undefined);
  const errorMessage = actionData?.error ?? (calendarBannerIsError ? calendarBanner : undefined);

  const needsAuth = connection?.status === "needs_reauth";
  function permission(grant: "freebusy" | "write", title: string, granted = false) {
    return <div className="calendar-setting-row">
      <div className="permission-title">
        <h3>{title}</h3>
        <ConnectionState active={granted} reauth={granted && needsAuth}>
          {granted ? (needsAuth ? "要再接続" : "許可済み") : "未許可"}
        </ConnectionState>
      </div>
      <Form method="post" action="/auth/google-calendar/start">
        <input type="hidden" name="circle_id" value={circle.id} />
        <input type="hidden" name="grant" value={grant} />
        <button type="submit" className="button secondary compact-button" aria-label={title + (granted ? (needsAuth ? "を再接続" : "を再許可") : "を許可")}>
          {granted ? (needsAuth ? "再接続" : "再許可") : "許可する"}
        </button>
      </Form>
    </div>;
  }

  return <div className="workspace-page stack narrow-page settings-page">
    <PageTitle title="設定" />
    <Feedback message={errorMessage} />
    <StatusMessage message={savedMessage} />

    <section className="account-summary" aria-label="アカウント情報">
      <div>
        <h2>{circle.display_name}</h2>
        <p className="field-hint">{circle.name} · 日本時間（Asia/Tokyo）</p>
      </div>
      <Form method="post" action="/logout"><button type="submit" className="button secondary compact-button">ログアウト</button></Form>
    </section>

    <section className="settings-section stack compact" aria-labelledby="gcal-heading">
      <div className="permission-title">
        <h2 id="gcal-heading">Google カレンダー</h2>
        {calendarConfigured && <ConnectionState active={!!connection} reauth={needsAuth}>
          {!connection ? "未接続" : needsAuth ? "再接続が必要" : "接続中"}
        </ConnectionState>}
      </div>
      {connection && <p className="connection-info">
        <span>{connection.accountLabel}</span>
        {connection.lastSyncedAt && <span>最終同期　{formatInstant(connection.lastSyncedAt)}</span>}
      </p>}
      <p className="field-hint">
        {!connection && "個人の Gmail も使えます。"}予定名は読み取りません。空き時間の確認と専用カレンダーへの登録は個別に許可できます。
      </p>
      {inAppBrowser && <p className="feedback">
        LINE・Discord 内ブラウザでは Google 連携を完了できません。Safari や Chrome などの外部ブラウザで開いてから接続してください。
      </p>}
      {!calendarConfigured ? (
        <p className="muted">この環境では Google カレンダー連携がまだ設定されていません。</p>
      ) : (
        <div className="calendar-preferences">
          <div className="preference-block">
            {permission("freebusy", "空き時間の確認", connection?.hasFreeBusy)}
            {connection?.hasFreeBusy && <label className="checkbox-row">
              <input type="hidden" form="calendar-prefs" name="share_availability" value="0" />
              <input type="checkbox" form="calendar-prefs" name="share_availability" value="1" defaultChecked={connection.shareAvailability} />
              <span>このサークルに空き人数を共有する（同意した人が3人以上の場合のみ）</span>
            </label>}
          </div>
          <div className="preference-block">
            {permission("write", "確定予定の自動登録", connection?.hasWrite)}
            {connection?.hasWrite && <fieldset className="sync-target">
              <legend className="sr-only">自動登録する確定予定</legend>
              <div className="sync-options">
                <label>
                  <input type="radio" form="calendar-prefs" name="sync_mode" value="not_declined" defaultChecked={connection.syncMode === "not_declined"} />
                  <span>不参加以外</span>
                </label>
                <label>
                  <input type="radio" form="calendar-prefs" name="sync_mode" value="going" defaultChecked={connection.syncMode === "going"} />
                  <span>参加のみ</span>
                </label>
                <label>
                  <input type="radio" form="calendar-prefs" name="sync_mode" value="off" defaultChecked={connection.syncMode === "off"} />
                  <span>オフ</span>
                </label>
              </div>
            </fieldset>}
          </div>
          {connection && (connection.hasFreeBusy || connection.hasWrite) && <Form method="post" id="calendar-prefs">
            <input type="hidden" name="intent" value="calendar_prefs" />
            <button type="submit" className="button secondary compact-button" aria-label="連携設定を保存">保存</button>
          </Form>}
          {connection && <div className="danger-zone">
            <ConfirmDialog
              trigger="Google カレンダーの接続を解除"
              title="Google カレンダーの接続を解除しますか？"
              confirm="解除する"
              description="トークンを失効させ、このアプリからの参照・自動登録を停止します。"
              triggerClassName="button text-button danger-text compact-button"
              confirmClassName="button danger"
            >
              <input type="hidden" name="intent" value="calendar_disconnect" />
              {connection.hasWrite && <label className="checkbox-row">
                <input type="checkbox" name="delete_calendar" value="1" defaultChecked />
                <span>アプリ専用の「ShibaLab Schedule」カレンダーも削除する</span>
              </label>}
            </ConfirmDialog>
          </div>}
        </div>
      )}
    </section>

    <section className="settings-section stack compact">
      <h2>サポート</h2>
      <Link to={`/c/${circle.id}/feedback`}>改善提案・不具合を送る{circle.role !== "member" && "／投稿を見る"}</Link>
    </section>
    {circle.role !== "member" && <details className="settings-section circle-admin">
      <summary>サークル管理</summary>
      <Link to={`/c/${circle.id}/members`}>メンバーの招待・承認・権限管理、Discord 連携</Link>
    </details>}
  </div>;
}
