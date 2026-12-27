import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ReauthDialog } from "./Auth";
import { LanguageToggle } from "./LanguageToggle";
import { api, ApiError } from "./api";
import { useT } from "./i18n";
import { sealCredential } from "./credential-envelope";

type Mode = "once" | "save" | "reuse";
interface Review {
  canSave: boolean;
  canReuse: boolean;
  revision: string;
  context: string;
  recipient: string;
  scope: {
    mode: Mode;
    retainUntil: number;
    principalId: string;
    engineId: string;
    consumerId: string;
    operation: string;
    target: string;
    revision: string;
    keyId: string;
    useUntil: number;
  };
}

export function takeLocator() {
  const locator = /^#vault\/([a-f0-9]{64})$/.exec(location.hash)?.[1];
  if (locator) history.replaceState(null, "", location.pathname);
  return locator;
}

export function useVaultLocator() {
  const [locator, setLocator] = useState<string>();
  useEffect(() => {
    function capture() {
      const value = takeLocator();
      if (value) setLocator(value);
    }
    capture();
    window.addEventListener("hashchange", capture);
    return () => window.removeEventListener("hashchange", capture);
  }, []);
  return locator;
}

export function VaultApproval({ locator }: { locator: string }) {
  const { t, lang } = useT();
  const field = useRef<HTMLInputElement>(null);
  const generation = useRef(0);
  const retry = useRef<number | undefined>(undefined);
  const [review, setReview] = useState<Review>();
  const [reauth, setReauth] = useState(false);
  const [result, setResult] = useState<"waiting" | "unknown" | "granted" | "denied" | "expired" | "unavailable">();
  const [busy, setBusy] = useState(false);

  const [invalid, setInvalid] = useState(false);
  function clear() {
    if (field.current) field.current.value = "";
  }
  function exit() {
    generation.current++;
    window.clearTimeout(retry.current);
    clear();
    setReview(undefined);
    setResult("expired");
  }
  function failure(error: unknown, submitted = false) {
    clear();
    setReview(undefined);
    if (error instanceof ApiError && error.code === "REAUTH_REQUIRED") {
      setResult(undefined);
      setReauth(true);
    }
    else if (!submitted || (error instanceof ApiError && error.code === "CREDENTIAL_NOT_FOUND"))
      setResult("unavailable");
    else setResult("unknown");
  }
  async function lookup(mode: Mode = "once") {
    const id = ++generation.current;
    setInvalid(false);
    clear();
    setReview(undefined);
    try {
      const data = await api<Review | { state: "awaiting_navigation" }>("vault/lookup", { locator, mode });
      if (id !== generation.current) return;
      if ("state" in data) {
        if (data.state !== "awaiting_navigation") return failure(data);
        setResult("waiting");
        // The Gateway ends this state at the original navigation deadline.
        retry.current = window.setTimeout(() => {
          if (id === generation.current) void lookup(mode);
        }, 500);
        return;
      }
      setResult(undefined);
      setReview(data);
    } catch (error) {
      if (id === generation.current) failure(error);
    }
  }
  useLayoutEffect(() => {
    const id = generation.current;
    queueMicrotask(() => {
      if (generation.current === id) void lookup();
    });
    window.addEventListener("pagehide", exit);
    return () => {
      generation.current++;
      window.clearTimeout(retry.current);
      clear();
      window.removeEventListener("pagehide", exit);
    };
  }, [locator]);
  useEffect(() => {
    if (!review) return;
    const timer = setTimeout(exit, Math.max(0, review.scope.useUntil - Date.now()));
    return () => clearTimeout(timer);
  }, [review]);
  async function decide(action: "approve" | "deny") {
    if (!review || busy) return;
    const id = generation.current;
    if (action === "approve" && review.scope.mode !== "reuse") {
      const bytes = new TextEncoder().encode(field.current?.value ?? "");
      const length = bytes.length;
      bytes.fill(0);
      if (!length || length > 4096) {
        setInvalid(true);
        field.current?.focus();
        return;
      }
    }
    setBusy(true);
    let submitted = false;
    try {
      const payload =
        action === "approve" && review.scope.mode !== "reuse"
          ? sealCredential(review.recipient, review.context, field.current!.value)
          : undefined;
      clear();
      const body = { locator, revision: review.revision, action, payload: await payload };
      if (id !== generation.current) return;
      setReview(undefined);
      submitted = true;
      const reply = await api<{ state: "granted" | "denied" | "unknown" }>("vault/decision", body);
      if (id === generation.current) setResult(reply.state === "granted" || reply.state === "denied" ? reply.state : "unknown");
    } catch (error) {
      if (id === generation.current) failure(error, submitted);
    } finally {
      setBusy(false);
    }
  }
  const scope = review?.scope;
  return (
    <main className="vault-approval">
      <LanguageToggle />
      <h1>{t("vault.title")}</h1>
      {reauth && (
        <ReauthDialog
          onCancel={() => {
            setReauth(false);
            exit();
          }}
          onConfirm={async (password) => {
            await api("reauth", { password });
            setReauth(false);
            await lookup();
          }}
        />
      )}
      {result && <p role="status">{t(`vault.${result}`)}</p>}
      {scope && (
        <>
          <dl>
            <dt>{t("vault.principal")}</dt>
            <dd>{scope.principalId}</dd>
            <dt>{t("vault.device")}</dt>
            <dd>{scope.engineId}</dd>
            {(["consumerId", "revision", "keyId", "operation", "target"] as const).map((key) => (
              <div key={key}>
                <dt>{t(`vault.${key}`)}</dt>
                <dd>{scope[key]}</dd>
              </div>
            ))}
            <dt>{t("vault.deadline")}</dt>
            <dd>{new Date(scope.useUntil).toLocaleString(lang)}</dd>
          </dl>
          <p>{t("vault.verify")}</p>
          <label>
            {t("vault.choice")}
            <select
              value={scope.mode}
              disabled={busy}
              onChange={(event) => void lookup(event.target.value as Mode)}
            >
              <option value="once">{t("vault.once")}</option>
              {review.canSave && <option value="save">{t("vault.save")}</option>}
              {review.canReuse && <option value="reuse">{t("vault.reuse")}</option>}
            </select>
          </label>
          {scope.mode === "save" && (
            <p>
              {t("vault.until")} {new Date(scope.retainUntil).toLocaleString(lang)}
            </p>
          )}
          {scope.mode !== "reuse" && (
            <>
              <label>
                {t("vault.secret")}
                <input
                  ref={field}
                  type="password"
                  name="reach-application-password"
                  autoComplete="new-password"
                  data-1p-ignore=""
                  data-lpignore="true"
                  data-bwignore=""
                  disabled={busy}
                  aria-invalid={invalid}
                  onInput={() => setInvalid(false)}
                />
              </label>
              {invalid && <p role="alert">{t("vault.invalidSecret")}</p>}
            </>
          )}
          <button disabled={busy} className="btn primary" onClick={() => void decide("approve")}>
            {t("vault.approve")}
          </button>
          <button disabled={busy} className="btn" onClick={() => void decide("deny")}>
            {t("vault.deny")}
          </button>
        </>
      )}
      <a href="/console/" onClick={exit}>
        {t("nav.overview")}
      </a>
    </main>
  );
}
