import { useEffect, useState } from "react";
import type { NotificationPreferences } from "shared";
import { useAuth } from "@/auth/useAuth";
import Notice from "@/components/common/Notice";
import type { PushState } from "@/notifications/push";
import { usePushNotifications } from "@/notifications/usePushNotifications";
import "./NotificationSettings.css";

/** Why the switch can't be used here, if it can't. */
const unavailable: Partial<Record<PushState, string>> = {
  needsInstall:
    "Partner alerts work in the LittleRoots app. Install it from your browser's menu (on iPhone and iPad: Share → Add to Home Screen), then open it from your home screen.",
  unsupported: "This device can't show notifications from LittleRoots.",
  denied: "Notifications are blocked for LittleRoots. Allow them in your device's settings, then come back.",
};

const kinds: { key: keyof NotificationPreferences; title: string; description: string }[] = [
  {
    key: "reactions",
    title: "Reactions",
    description: "When your partner loves one of your names or thinks it's cute.",
  },
  {
    key: "partnerLikes",
    title: "New likes and matches",
    description: "One summary after your partner likes new names, so you're not buzzed on every swipe.",
  },
];

/**
 * Notifications: a switch for this device, and which kinds of partner alerts to get.
 * The kinds are saved on the account, so they apply on every device.
 */
export default function NotificationSettings() {
  const { authRequest } = useAuth();
  const { state, busy, error, enable, disable } = usePushNotifications();
  const on = state === "subscribed";
  const reason = state ? unavailable[state] : undefined;

  const [prefs, setPrefs] = useState<NotificationPreferences | null>(null);
  const [prefsError, setPrefsError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    authRequest<NotificationPreferences>("/settings/notifications", { signal: controller.signal })
      .then(setPrefs)
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setPrefsError(err instanceof Error ? err.message : "Couldn't load your notification choices.");
      });
    return () => controller.abort();
  }, [authRequest]);

  const toggle = (key: keyof NotificationPreferences) => {
    if (!prefs) return;
    const previous = prefs;
    const next = { ...prefs, [key]: !prefs[key] };
    setPrefs(next);
    setPrefsError(null);
    authRequest("/settings/notifications", { method: "PUT", body: next }).catch((err: unknown) => {
      setPrefs(previous);
      setPrefsError(err instanceof Error ? err.message : "That didn't save. Please try again.");
    });
  };

  return (
    <section className="notify" aria-labelledby="notify-title">
      <div className="notify-row">
        <div className="notify-text">
          <h2 id="notify-title">Notifications</h2>
          <p id="notify-description">Get partner alerts on this device.</p>
        </div>
        <label className="notify-switch theme-default">
          <input
            type="checkbox"
            role="switch"
            checked={on}
            disabled={state === null || busy || reason !== undefined}
            aria-describedby="notify-description"
            onChange={() => void (on ? disable() : enable())}
          />
          <span className="notify-switch-track" aria-hidden="true" />
          <span className="notify-switch-label">Partner alerts</span>
        </label>
      </div>

      {reason && (
        <div className="notify-message">
          <Notice variant="info">{reason}</Notice>
        </div>
      )}
      {error && (
        <div className="notify-message">
          <Notice variant="error">{error}</Notice>
        </div>
      )}

      <fieldset className="notify-kinds" disabled={!prefs}>
        <legend>Tell me about</legend>
        {kinds.map((kind) => (
          <label key={kind.key} className="notify-kind">
            <input type="checkbox" checked={prefs?.[kind.key] ?? true} onChange={() => toggle(kind.key)} />
            <span>
              <strong>{kind.title}</strong>
              <span className="notify-kind-description">{kind.description}</span>
            </span>
          </label>
        ))}
      </fieldset>

      {prefsError && (
        <div className="notify-message">
          <Notice variant="error">{prefsError}</Notice>
        </div>
      )}
    </section>
  );
}
