import { CalendarDays, CalendarRange, ListChecks, MessageSquarePlus, Settings } from "lucide-react";
import { Link, NavLink, Outlet } from "react-router";
import type { Route } from "./+types/circle";
import { Brand } from "../components/common";
import { membership } from "../lib/access.server";

export async function loader({ context, params }: Route.LoaderArgs) {
  return (await membership(context, params.circleId)).circle;
}

export default function Circle({ loaderData: circle }: Route.ComponentProps) {
  const base = `/c/${circle.id}`;
  const items = [
    [base, "カレンダー", CalendarDays], [`${base}/events`, "イベント", CalendarRange],
    [`${base}/polls`, "日程調整", ListChecks],
    [`${base}/settings`, "設定", Settings],
  ] as const;
  // Remove this shortcut after the trial. Settings always links to feedback.
  const feedback = <NavLink className="feedback-link" to={base + "/feedback"} aria-label="改善提案" title="改善提案">
    <MessageSquarePlus size={18} aria-hidden="true" /><span>改善提案</span>
  </NavLink>;
  return <div className="workspace">
    <header className="mobile-topbar">
      <Brand />
      {feedback}
      <Link to={`${base}/settings`} className="header-status-chip is-logged-in" aria-label={`ログイン中：${circle.display_name}（設定を開く）`}>
        <span className="status-dot" aria-hidden="true" />
        <span className="status-name">{circle.display_name}</span>
      </Link>
    </header>
    <aside className="sidebar">
      <div className="sidebar-header"><Brand />{circle.name !== "ShibaLab" && <p>{circle.name}</p>}</div>
      <nav aria-label="メインナビゲーション">
        {items.map(([to, label, Icon]) => <NavLink key={to} end={to === base} to={to}>
          <Icon size={19} aria-hidden="true" /><span>{label}</span></NavLink>)}
      </nav>
      <div className="sidebar-account">
        {feedback}
        <Link to={`${base}/settings`} className="member-profile" aria-label={`ログイン中：${circle.display_name}（設定を開く）`}>
          <span className="avatar" aria-hidden="true">{Array.from(circle.display_name)[0]}</span>
          <span className="member-profile-meta">
            <strong>{circle.display_name}</strong>
            <small><span className="status-dot" aria-hidden="true" />ログイン中</small>
          </span>
        </Link>
      </div>
    </aside>
    <main id="main" className="workspace-main"><Outlet /></main>
  </div>;
}
