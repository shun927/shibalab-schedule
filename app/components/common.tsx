import { useEffect, useId, useRef, useState } from "react";
import type { ReactNode } from "react";
import { useNavigation } from "react-router";
import { Form } from "./form";

export function Brand() {
  return <a className="brand" href="/" aria-label="ShibaLab Schedule トップ">
    <img className="brand-mark" src="/shibalab-logo.svg" alt="" width="36" height="26" />
    <span>ShibaLab Schedule</span>
  </a>;
}

export function PublicPage({ children, status }: { children: ReactNode; status?: ReactNode }) {
  return <div className="public-layout">
    <header className="public-top">
      <div className="public-top-inner">
        <Brand />
        {status}
      </div>
    </header>
    <main id="main" className="public-main">{children}</main>
  </div>;
}

export function Feedback({ message }: { message?: string }) {
  const node = useRef<HTMLParagraphElement>(null);
  useEffect(() => { if (message) node.current?.focus(); }, [message]);
  return message ? <p ref={node} tabIndex={-1} className="feedback error" role="alert">{message}</p> : null;
}

/**
 * Polite live region for completed operations. The region stays in the document so screen readers
 * announce each new result; it is emptied while a submission is in flight so a repeated result is read again.
 */
export function StatusMessage({ message }: { message?: string }) {
  const busy = useNavigation().state !== "idle";
  const text = busy ? "" : message ?? "";
  return <p role="status" aria-atomic="true" className={text ? "feedback success" : "sr-only"}>{text}</p>;
}

// Invoker Commands open and close the dialog without script; older browsers fall back to showModal()/close().
const invokerCommands = () => typeof HTMLButtonElement !== "undefined" && "commandForElement" in HTMLButtonElement.prototype;
const command = (action: "show-modal" | "close", target: string) => ({ command: action, commandfor: target }) as Record<string, string>;

/**
 * A trigger button and a native modal confirmation that posts its own form. Place it outside other forms
 * and pass the submitted fields as children. Cancel comes first so the dialog focuses the safe action.
 */
export function ConfirmDialog({ trigger, title, confirm, children, triggerClassName = "button secondary",
  confirmClassName = "button primary", description }: {
  trigger: string; title: string; confirm: string; children?: ReactNode;
  triggerClassName?: string; confirmClassName?: string; description?: string;
}) {
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  return <>
    <button type="button" className={triggerClassName} aria-haspopup="dialog" {...command("show-modal", id)}
      onClick={() => { if (!invokerCommands() && !dialog.current?.open) dialog.current?.showModal(); }}>{trigger}</button>
    <dialog ref={dialog} id={id} className="confirm-dialog" aria-labelledby={`${id}-title`}
      aria-describedby={description ? `${id}-description` : undefined}>
      <Form method="post" className="stack compact" onSubmit={() => dialog.current?.close()}>
        <h1 id={`${id}-title`}>{title}</h1>
        {description && <p id={`${id}-description`}>{description}</p>}
        {children}
        <div className="actions">
          <button type="button" className="button secondary" {...command("close", id)}
            ref={node => { node?.setAttribute("autofocus", ""); }}
            onClick={() => { if (!invokerCommands()) dialog.current?.close(); }}>キャンセル</button>
          <button type="submit" className={confirmClassName}>{confirm}</button>
        </div>
      </Form>
    </dialog>
  </>;
}

export function PageTitle({ title, children }: { title: string; children?: ReactNode }) {
  return <header className="page-title"><h1>{title}</h1>{children && <div className="actions">{children}</div>}</header>;
}

export function ShareLink({ label, url, primaryCopy = false, shareTitle, shareText, hint }: {
  label: string; url: string; primaryCopy?: boolean; shareTitle?: string; shareText?: string; hint?: string;
}) {
  const input = useRef<HTMLInputElement>(null);
  const copyButton = useRef<HTMLButtonElement>(null);
  const [message, setMessage] = useState("");
  useEffect(() => { if (primaryCopy) copyButton.current?.focus(); }, [primaryCopy]);
  const share = async () => {
    try {
      if (navigator.share) {
        await navigator.share({ url, title: shareTitle ?? "ShibaLab Schedule", ...(shareText ? { text: shareText } : {}) });
        return;
      }
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") return;
    }
    await copy(url, "リンクをコピーしました。");
  };
  const copy = async (content = url, success = "リンクをコピーしました。") => {
    try {
      await navigator.clipboard.writeText(content);
      setMessage(success);
    } catch {
      input.current?.focus();
      input.current?.select();
      setMessage("表示中のリンクを選択してコピーしてください。");
    }
  };
  return <div className="share-box">
    <label className="field-label"><span className="label-text">{label}</span><input ref={input} readOnly value={url} onFocus={event => event.currentTarget.select()} /></label>
    <div className="actions">
      <button ref={copyButton} type="button" className={`button ${primaryCopy ? "primary" : "secondary"}`} onClick={() => copy()}>{primaryCopy ? "リンクをコピー" : "コピー"}</button>
      <button type="button" className="button secondary" onClick={share}>共有</button>
    </div>
    {hint && <p className="field-hint share-hint">{hint}</p>}
    <div role="status">{message}</div>
  </div>;
}
