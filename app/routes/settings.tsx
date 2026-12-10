import { data } from "react-router";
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
      const shareRaw = form.get("share_availability");
      const shareAvailability = shareRaw !== null ? shareRaw === "1" : undefined;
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

export default function Settings({ loaderData, actionData }: Route.ComponentProps) {
  const { circle, connection, calendarConfigured, inAppBrowser, calendarBanner, calendarBannerIsError } = loaderData;
  const savedMessage = actionData && "saved" in actionData ? actionData.saved : (!calendarBannerIsError ? calendarBanner : undefined);
  const errorMessage = actionData?.error ?? (calendarBannerIsError ? calendarBanner : undefined);

  return <div className="workspace-page stack narrow-page">
    <PageTitle title="設定" />
    <Feedback message={errorMessage} />
    <StatusMessage message={savedMessage} />

    <section className="panel form-panel stack">
      <h2>アカウント情報</h2>
      <dl className="detail-list">
        <div><dt>表示名</dt><dd>{circle.display_name}</dd></div>
        <div><dt>サークル</dt><dd>{circle.name}</dd></div>
        <div><dt>タイムゾーン</dt><dd>日本時間（Asia/Tokyo）</dd></div>
      </dl>
      <div className="settings-actions">
        <Form method="post" action="/logout"><button type="submit" className="button secondary logout-button">ログアウト</button></Form>
      </div>
    </section>

    <section className="panel form-panel stack compact" aria-labelledby="gcal-heading">
      <h2 id="gcal-heading">Google カレンダー</h2>
      <p className="field-hint">
        予定名は読み取りません。普段使っている Google アカウント（個人 Gmail も可）を接続でき、空き・予定ありの判定と専用カレンダー（ShibaLab Schedule）への登録だけに使います。
      </p>

      {inAppBrowser && <p className="feedback">
        LINE・Discord 内ブラウザでは Google 連携を完了できません。Safari や Chrome などの外部ブラウザで開いてから接続してください。
      </p>}

      {!calendarConfigured ? (
        <p className="muted">この環境では Google カレンダー連携がまだ設定されていません。</p>
      ) : (
        <div className="stack">
          <dl className="detail-list">
            <div>
              <dt>状態</dt>
              <dd>
                {!connection ? "未接続"
                  : connection.status === "needs_reauth" ? "再接続が必要"
                    : `接続中（${connection.accountLabel}）`}
              </dd>
            </div>
            {connection?.lastSyncedAt && <div>
              <dt>最終同期</dt>
              <dd>{formatInstant(connection.lastSyncedAt)}</dd>
            </div>}
          </dl>

          <div className="calendar-setting-row">
            <div className="stack tight">
              <strong>空き時間の確認</strong>
              <span className="muted">{connection?.hasFreeBusy ? "許可済み" : "未許可"}</span>
            </div>
            <Form method="post" action="/auth/google-calendar/start">
              <input type="hidden" name="circle_id" value={circle.id} />
              <input type="hidden" name="grant" value="freebusy" />
              <button type="submit" className="button secondary compact-button">
                {connection?.hasFreeBusy ? (connection.status === "needs_reauth" ? "再接続" : "再許可") : "空き時間の確認を許可"}
              </button>
            </Form>
          </div>

          <div className="calendar-setting-row">
            <div className="stack tight">
              <strong>確定予定の自動登録</strong>
              <span className="muted">{connection?.hasWrite ? "許可済み（専用カレンダー）" : "未許可"}</span>
            </div>
            <Form method="post" action="/auth/google-calendar/start">
              <input type="hidden" name="circle_id" value={circle.id} />
              <input type="hidden" name="grant" value="write" />
              <button type="submit" className="button secondary compact-button">
                {connection?.hasWrite ? (connection.status === "needs_reauth" ? "再接続" : "再許可") : "自動登録を許可"}
              </button>
            </Form>
          </div>

          {connection && <Form method="post" className="stack compact">
            <input type="hidden" name="intent" value="calendar_prefs" />
            {connection.hasFreeBusy && <label className="checkbox-row">
              <input type="hidden" name="share_availability" value="0" />
              <input type="checkbox" name="share_availability" value="1" defaultChecked={connection.shareAvailability} />
              <span>このサークルの候補集計に空き人数だけ共有する（3人以上で表示）</span>
            </label>}
            {connection.hasWrite && <fieldset className="segment-field">
              <legend>自動登録する確定予定</legend>
              <div className="segment-group">
                <label>
                  <input type="radio" name="sync_mode" value="not_declined" defaultChecked={connection.syncMode === "not_declined"} />
                  <span>不参加以外</span>
                </label>
                <label>
                  <input type="radio" name="sync_mode" value="going" defaultChecked={connection.syncMode === "going"} />
                  <span>参加のみ</span>
                </label>
                <label>
                  <input type="radio" name="sync_mode" value="off" defaultChecked={connection.syncMode === "off"} />
                  <span>オフ</span>
                </label>
              </div>
            </fieldset>}
            {(connection.hasFreeBusy || connection.hasWrite) && <div className="actions">
              <button type="submit" className="button primary compact-button">連携設定を保存</button>
            </div>}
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
  </div>;
}
