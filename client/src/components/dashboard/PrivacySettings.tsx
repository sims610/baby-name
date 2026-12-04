import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import type { FavoritesVisibility } from "shared";
import { useAuth } from "@/auth/useAuth";
import Notice from "@/components/common/Notice";
import "./PrivacySettings.css";

const options: { value: FavoritesVisibility; title: string; description: string; icon: ReactNode }[] = [
  {
    value: "private",
    title: "Only me",
    description: "Your favorites stay private. Your partner won't see your matches either.",
    icon: (
      <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2.2">
        <rect x="5" y="11" width="14" height="10" rx="2" />
        <path d="M8 11V8a4 4 0 0 1 8 0v3" strokeLinecap="round" />
      </svg>
    ),
  },
  {
    value: "partner",
    title: "My partner",
    description: "Your linked partner can see your favorites and your matches.",
    icon: "♥",
  },
  {
    value: "public",
    title: "Anyone with the link",
    description: "Anyone you send your link to can see your favorites and top picks. Your partner still sees them too.",
    icon: "✦",
  },
];

/** Who can see the names the user liked. Saved on the server, so it applies to Matches. */
export default function PrivacySettings() {
  const { authRequest } = useAuth();
  const [visibility, setVisibility] = useState<FavoritesVisibility | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    authRequest<{ favoritesVisibility: FavoritesVisibility }>("/settings", { signal: controller.signal })
      .then((data) => setVisibility(data.favoritesVisibility))
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setError(err instanceof Error ? err.message : "Couldn't load your privacy setting.");
      });
    return () => controller.abort();
  }, [authRequest]);

  const choose = (value: FavoritesVisibility) => {
    const previous = visibility;
    setVisibility(value);
    setError(null);
    authRequest("/settings", { method: "PUT", body: { favoritesVisibility: value } }).catch((err: unknown) => {
      setVisibility(previous);
      setError(err instanceof Error ? err.message : "That didn't save. Please try again.");
    });
  };

  return (
    <section className="privacy" aria-labelledby="privacy-title">
      <div className="privacy-header">
        <h2 id="privacy-title">Privacy</h2>
        <p>Choose who can see the names you liked.</p>
      </div>

      <fieldset className="privacy-options">
        <legend className="privacy-legend">Who can see your favorites</legend>
        {options.map((option) => (
          <label key={option.value} className="privacy-option theme-default">
            <input
              type="radio"
              name="favorites-visibility"
              value={option.value}
              checked={visibility === option.value}
              disabled={visibility === null}
              onChange={() => choose(option.value)}
            />
            <span className="privacy-option-icon" aria-hidden="true">
              {option.icon}
            </span>
            <span className="privacy-option-text">
              <strong>{option.title}</strong>
              <span>{option.description}</span>
            </span>
            <span className="privacy-option-check" aria-hidden="true">
              ✓
            </span>
          </label>
        ))}
      </fieldset>

      {visibility === "public" && <ShareLink />}

      {error && (
        <div className="privacy-error">
          <Notice variant="error">{error}</Notice>
        </div>
      )}
    </section>
  );
}

/** The user's "anyone with the link" address, to copy or share. Shown while visibility is public. */
function ShareLink() {
  const { authRequest } = useAuth();
  const [token, setToken] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [resetting, setResetting] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    authRequest<{ token: string }>("/share", { signal: controller.signal })
      .then((data) => setToken(data.token))
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setError(err instanceof Error ? err.message : "Couldn't load your link.");
      });
    return () => controller.abort();
  }, [authRequest]);

  // BASE_URL keeps the link right when the app runs from a subpath.
  const url = token ? new URL(`${import.meta.env.BASE_URL}shared/${token}`, window.location.origin).toString() : "";
  const canShare = typeof navigator.share === "function";

  const copy = () => {
    void navigator.clipboard?.writeText(url).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  };

  const share = () => {
    navigator.share({ title: "Our baby name favorites", url }).catch(() => {
      // Closing the share sheet rejects too; nothing to tell the user.
    });
  };

  const reset = async () => {
    setResetting(true);
    setError(null);
    try {
      const data = await authRequest<{ token: string }>("/share/reset", { method: "POST" });
      setToken(data.token);
      setCopied(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't make a new link. Please try again.");
    } finally {
      setResetting(false);
    }
  };

  return (
    <div className="privacy-share">
      <label className="privacy-share-label" htmlFor="privacy-share-url">
        Your share link
      </label>
      <div className="privacy-share-row">
        <input
          id="privacy-share-url"
          className="privacy-share-url"
          readOnly
          value={token ? url : "Making your link…"}
          onFocus={(e) => e.currentTarget.select()}
        />
        <button type="button" className="privacy-share-btn theme-default" onClick={copy} disabled={!token}>
          {copied ? "Copied" : "Copy"}
        </button>
        {canShare && (
          <button type="button" className="privacy-share-btn theme-default" onClick={share} disabled={!token}>
            Share
          </button>
        )}
      </div>
      <p className="privacy-share-note">
        Anyone with this link can see your favorites without signing in. Choose another option above to turn it off,
        or{" "}
        <button type="button" className="privacy-share-reset" onClick={reset} disabled={!token || resetting}>
          {resetting ? "making a new link…" : "make a new link"}
        </button>{" "}
        so the old one stops working.
      </p>
      {error && <Notice variant="error">{error}</Notice>}
    </div>
  );
}
