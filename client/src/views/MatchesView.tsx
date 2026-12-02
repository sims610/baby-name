import { useCallback, useEffect, useState } from "react";
import type { SubmitEvent } from "react";
import { Link } from "react-router";
import type { FavoriteName, NameReaction, Partner, PartnerMatches } from "shared";
import { useAuth } from "@/auth/useAuth";
import { useDemoMode } from "@/auth/useDemoMode";
import DemoModeToggle from "@/components/common/DemoModeToggle";
import Notice from "@/components/common/Notice";
import PageTopbar from "@/components/common/PageTopbar";
import { DEMO_FAVORITES, DEMO_PARTNER } from "@/components/favorites/demoNames";
import NameCard from "@/components/favorites/NameCard";
import type { SavedName } from "@/components/favorites/NameCard";
import { nameDetailPath } from "@/components/favorites/nameDetailPath";
import { useNameDictionary, withDetails } from "@/components/favorites/useNameDictionary";
import { dismissNudge, isNudgeDismissed, offerPush } from "@/notifications/push";
import { usePushNotifications } from "@/notifications/usePushNotifications";
import "./matches.css";

type Reactions = PartnerMatches["reactions"];

/** The reactions you can give a name your partner liked, strongest first. */
const REACTIONS: { value: NameReaction; emoji: string; label: string; said: (who: string) => string }[] = [
  { value: "love", emoji: "😍", label: "Love it", said: (who) => `${who} loves it` },
  { value: "cute", emoji: "🥰", label: "Cute", said: (who) => `${who} thinks it's cute` },
  { value: "maybe", emoji: "🤔", label: "Maybe", said: (who) => `${who} isn't sure yet` },
];
const reactionInfo = (value: NameReaction) => REACTIONS.find((r) => r.value === value)!;

const initial = (name: string) => name.trim()[0]?.toUpperCase() ?? "?";
const firstName = (name: string | undefined) => name?.trim().split(/\s+/)[0] ?? "You";

/** Route-level page for `/matches`: names the user and their linked partner both liked. */
export default function MatchesView() {
  const { user } = useAuth();
  const [demoMode, setDemoMode] = useDemoMode();

  return (
    <main className="matches-page">
      <title>Matches | LittleRoots</title>
      <div className="matches-container">
        <PageTopbar current={{ to: "/matches", label: "Matches" }}>
          <DemoModeToggle on={demoMode} onChange={setDemoMode} hint="Sample partner and matches" />
        </PageTopbar>

        <header className="matches-heading">
          <span className="matches-eyebrow">YOUR MATCHES</span>
          <h1>Names you both love.</h1>
          <p>Link accounts with your partner and see where your favorites meet.</p>
        </header>

        {demoMode ? <DemoMatches you={firstName(user?.name)} /> : <LiveMatches you={firstName(user?.name)} />}
      </div>
    </main>
  );
}

/** Sample matches between the demo favorites and a demo partner's. */
function DemoMatches({ you }: { you: string }) {
  const partnerNames = new Set(DEMO_PARTNER.favorites.map((f) => f.name));
  const yourNames = new Set(DEMO_FAVORITES.map((f) => f.name));
  const onlyYou = DEMO_FAVORITES.filter((f) => !partnerNames.has(f.name));
  // The demo partner already reacted to a couple of your names; yours stay on this page only.
  const [reactions, setReactions] = useState<Reactions>(() => ({
    yours: {},
    theirs: Object.fromEntries(onlyYou.slice(0, 2).map((f, i) => [f.name, i === 0 ? "love" : "cute"])),
  }));
  const react = async (name: string, reaction: NameReaction | null) => {
    setReactions((current) => ({ ...current, yours: withReaction(current.yours, name, reaction) }));
  };

  return (
    <MatchesBoard
      you={you}
      partnerName={DEMO_PARTNER.name}
      status="Linked · demo"
      shared
      matches={DEMO_FAVORITES.filter((f) => partnerNames.has(f.name))}
      onlyYou={onlyYou}
      onlyPartner={DEMO_PARTNER.favorites.filter((f) => !yourNames.has(f.name))}
      reactions={reactions}
      onReact={react}
    />
  );
}

type LiveState =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "unlinked"; inviteCode: string }
  | { kind: "linked"; result: PartnerMatches };

/** The real partner link: an invite code to share, or the comparison once linked. */
function LiveMatches({ you }: { you: string }) {
  const { authRequest } = useAuth();
  const [state, setState] = useState<LiveState>({ kind: "loading" });

  const load = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const { partner, inviteCode } = await authRequest<{ partner: Partner | null; inviteCode: string }>(
          "/partner",
          { signal },
        );
        if (!partner) {
          setState({ kind: "unlinked", inviteCode });
          return;
        }
        const result = await authRequest<PartnerMatches>("/partner/matches", { signal });
        setState({ kind: "linked", result });
      } catch (err) {
        if (signal?.aborted) return;
        setState({ kind: "error", message: err instanceof Error ? err.message : "Couldn't load your matches." });
      }
    },
    [authRequest],
  );

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const [reactError, setReactError] = useState<string | null>(null);

  // Shows the reaction right away, and puts it back if the server says no.
  const react = async (name: string, reaction: NameReaction | null) => {
    if (state.kind !== "linked") return;
    const before = state.result.reactions;
    const show = (reactions: Reactions) =>
      setState((current) => (current.kind === "linked" ? { kind: "linked", result: { ...current.result, reactions } } : current));
    show({ ...before, yours: withReaction(before.yours, name, reaction) });
    setReactError(null);
    try {
      const path = `/partner/reactions/${encodeURIComponent(name)}`;
      await (reaction
        ? authRequest(path, { method: "PUT", body: { reaction } })
        : authRequest(path, { method: "DELETE" }));
    } catch (err) {
      show(before);
      setReactError(err instanceof Error ? err.message : "That reaction didn't save. Please try again.");
    }
  };

  const unlink = async (partnerName: string) => {
    if (!window.confirm(`Unlink from ${partnerName}? You can link again any time with an invite code.`)) return;
    await authRequest("/partner", { method: "DELETE" }).catch(() => undefined);
    void load();
  };

  if (state.kind === "loading") {
    return (
      <p className="matches-status" role="status">
        Checking your partner link…
      </p>
    );
  }
  if (state.kind === "error") {
    return (
      <div className="matches-notice">
        <Notice variant="error" title="Couldn't load matches">
          {state.message}
        </Notice>
      </div>
    );
  }
  if (state.kind === "unlinked") {
    return <LinkPartner you={you} inviteCode={state.inviteCode} onLinked={() => void load()} />;
  }

  const { result } = state;
  // The server lists favorites oldest first; show the newest first like everywhere else.
  const newest = (names: FavoriteName[]) => [...names].reverse();
  return (
    <>
      <NotificationNudge partnerName={firstName(result.partner.name)} />
      {reactError && (
        <div className="matches-notice">
          <Notice variant="error">{reactError}</Notice>
        </div>
      )}
      <MatchesBoard
        you={you}
        partnerName={result.partner.name}
        status={`Linked with ${result.partner.email}`}
        shared={result.shared}
        matches={newest(result.matches)}
        onlyYou={newest(result.onlyYou)}
        onlyPartner={newest(result.onlyPartner)}
        reactions={result.reactions}
        onReact={react}
        onUnlink={() => unlink(result.partner.name)}
      />
    </>
  );
}

/**
 * Fallback ask for notifications, in the installed app only. Most people are asked when
 * they click Link or Copy; this catches a partner who shared their code without either.
 */
function NotificationNudge({ partnerName }: { partnerName: string }) {
  const { state, busy, error, enable } = usePushNotifications();
  const [dismissed, setDismissed] = useState(isNudgeDismissed);

  if (dismissed || (state !== "prompt" && !error)) return null;

  const close = () => {
    dismissNudge();
    setDismissed(true);
  };

  return (
    <section className="matches-nudge theme-default" aria-labelledby="matches-nudge-title">
      <span className="matches-nudge-icon" aria-hidden="true">
        🔔
      </span>
      <div className="matches-nudge-text">
        <h2 id="matches-nudge-title">Know what {partnerName} thinks</h2>
        <p>Get a notification when {partnerName} reacts to your names, or finds new ones to love.</p>
        {error && <Notice variant="error">{error}</Notice>}
      </div>
      <div className="matches-nudge-actions">
        <button type="button" className="matches-btn theme-default" disabled={busy} onClick={() => void enable()}>
          {busy ? "Turning on…" : "Turn on"}
        </button>
        <button type="button" className="matches-nudge-dismiss" onClick={close}>
          Not now
        </button>
      </div>
    </section>
  );
}

/** Not linked yet: share your code, or enter your partner's. */
function LinkPartner({ you, inviteCode, onLinked }: { you: string; inviteCode: string; onLinked: () => void }) {
  const { token, authRequest } = useAuth();
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [linking, setLinking] = useState(false);
  const [copied, setCopied] = useState(false);

  async function handleSubmit(e: SubmitEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!code.trim()) return;
    // Linking is when partner alerts start to matter. Asked first, while still inside the click.
    offerPush(token);
    setLinking(true);
    setError(null);
    try {
      await authRequest("/partner", { method: "POST", body: { code: code.trim() } });
      onLinked();
    } catch (err) {
      setError(err instanceof Error ? err.message : "That code didn't work. Please try again.");
    } finally {
      setLinking(false);
    }
  }

  const copy = () => {
    void navigator.clipboard?.writeText(inviteCode).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
    // Sharing the code is this partner's only click before linking: ask for partner alerts now.
    offerPush(token);
  };

  return (
    <section className="matches-link">
      <div className="matches-avatars" aria-hidden="true">
        <span className="matches-avatar theme-default">{initial(you)}</span>
        <span className="matches-avatar-heart">♥</span>
        <span className="matches-avatar matches-avatar-empty">?</span>
      </div>
      <h2>Link with your partner</h2>
      <p>
        Share your code with your partner, or enter theirs. Once you're linked, every name you both like shows up
        here.
      </p>

      <div className="matches-link-grid">
        <div className="matches-link-box">
          <span className="matches-link-label">Your invite code</span>
          <div className="matches-code-row">
            <code className="matches-code">{inviteCode}</code>
            <button type="button" className="matches-copy" onClick={copy}>
              {copied ? "Copied" : "Copy"}
            </button>
          </div>
        </div>

        <form className="matches-link-box" onSubmit={handleSubmit}>
          <label className="matches-link-label" htmlFor="partner-code">
            Partner's code
          </label>
          <div className="matches-code-row">
            <input
              id="partner-code"
              className="matches-code-input"
              value={code}
              maxLength={12}
              placeholder="e.g. K7MPQ2"
              autoComplete="off"
              onChange={(e) => setCode(e.target.value.toUpperCase())}
            />
            <button type="submit" className="matches-btn theme-default" disabled={linking || !code.trim()}>
              {linking ? "Linking…" : "Link"}
            </button>
          </div>
        </form>
      </div>

      {error && (
        <div className="matches-link-error">
          <Notice variant="error">{error}</Notice>
        </div>
      )}
    </section>
  );
}

interface MatchesBoardProps {
  you: string;
  partnerName: string;
  status: string;
  /** False when the partner keeps their favorites private. */
  shared: boolean;
  matches: FavoriteName[];
  onlyYou: FavoriteName[];
  onlyPartner: FavoriteName[];
  reactions: Reactions;
  onReact: (name: string, reaction: NameReaction | null) => Promise<void>;
  onUnlink?: () => void;
}

/** The couple, the names you both like, and the ones only one of you likes. */
function MatchesBoard({
  you,
  partnerName,
  status,
  shared,
  matches,
  onlyYou,
  onlyPartner,
  reactions,
  onReact,
  onUnlink,
}: MatchesBoardProps) {
  const dictionary = useNameDictionary();
  const details = (names: FavoriteName[]) => names.map((n) => withDetails(n, dictionary));

  return (
    <>
      <section className="matches-couple" aria-label="Linked accounts">
        <div className="matches-avatars" aria-hidden="true">
          <span className="matches-avatar theme-default">{initial(you)}</span>
          <span className="matches-avatar-heart">♥</span>
          <span className="matches-avatar theme-default">{initial(partnerName)}</span>
        </div>
        <p className="matches-couple-names">
          {you} &amp; {partnerName}
        </p>
        <span className="matches-linked">{status}</span>

        <dl className="matches-stats">
          <div>
            <dt>Matches</dt>
            <dd>{matches.length}</dd>
          </div>
          <div>
            <dt>You liked</dt>
            <dd>{matches.length + onlyYou.length}</dd>
          </div>
          <div>
            <dt>{partnerName} liked</dt>
            <dd>{shared ? matches.length + onlyPartner.length : "–"}</dd>
          </div>
        </dl>

        {onUnlink && (
          <button type="button" className="matches-unlink" onClick={onUnlink}>
            Unlink
          </button>
        )}
      </section>

      {!shared ? (
        <div className="matches-notice">
          <Notice variant="info" title={`${partnerName} keeps their favorites private`}>
            Matches will show up once they share their favorites with you from their Dashboard.
          </Notice>
        </div>
      ) : (
        <>
          <section className="matches-section" aria-labelledby="matches-both-title">
            <h2 id="matches-both-title" className="matches-section-title">
              It's a match <span className="matches-count">{matches.length}</span>
            </h2>
            {matches.length === 0 ? (
              <p className="matches-status">No matches yet. When you both like a name, it lands here.</p>
            ) : (
              <ul className="matches-grid">
                {details(matches).map((name) => (
                  <li key={name.name}>
                    <NameCard name={name} badge="♥ Match" />
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="matches-section" aria-labelledby="matches-deciding-title">
            <h2 id="matches-deciding-title" className="matches-section-title">
              Still deciding
            </h2>
            <div className="matches-columns">
              <NameList
                title="Only you liked"
                names={details(onlyYou)}
                reactions={reactions.theirs}
                partnerName={firstName(partnerName)}
              />
              <ReactList
                title={`Only ${partnerName} liked`}
                names={details(onlyPartner)}
                reactions={reactions.yours}
                partnerName={firstName(partnerName)}
                onReact={onReact}
              />
            </div>
          </section>
        </>
      )}

      <div className="matches-footer">
        <Link to="/discover" className="matches-btn theme-default">
          Discover more names <span aria-hidden="true">→</span>
        </Link>
      </div>
    </>
  );
}

function withReaction(reactions: Record<string, NameReaction>, name: string, reaction: NameReaction | null) {
  const next = { ...reactions };
  if (reaction) next[name] = reaction;
  else delete next[name];
  return next;
}

/** Names only you liked, as gender-colored chips, with your partner's reaction if they gave one. */
function NameList({
  title,
  names,
  reactions,
  partnerName,
}: {
  title: string;
  names: SavedName[];
  reactions: Record<string, NameReaction>;
  partnerName: string;
}) {
  return (
    <div className="matches-list">
      <h3>
        {title} <span className="matches-count">{names.length}</span>
      </h3>
      {names.length === 0 ? (
        <p className="matches-status">None right now.</p>
      ) : (
        <ul className="matches-chips">
          {names.map((name) => {
            const reaction = reactions[name.name] ? reactionInfo(reactions[name.name]) : null;
            return (
              <li key={name.name} className={`theme-${name.gender ?? "surprise"}`}>
                <Link to={nameDetailPath(name.name, name.gender)} title={name.meaning}>
                  {name.name}
                </Link>
                {reaction && (
                  <span className="matches-chip-reaction" role="img" aria-label={reaction.said(partnerName)} title={reaction.said(partnerName)}>
                    {reaction.emoji}
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

/** Names only your partner liked, each with buttons to tell them what you think. */
function ReactList({
  title,
  names,
  reactions,
  partnerName,
  onReact,
}: {
  title: string;
  names: SavedName[];
  reactions: Record<string, NameReaction>;
  partnerName: string;
  onReact: (name: string, reaction: NameReaction | null) => Promise<void>;
}) {
  return (
    <div className="matches-list">
      <h3>
        {title} <span className="matches-count">{names.length}</span>
      </h3>
      {names.length === 0 ? (
        <p className="matches-status">None right now.</p>
      ) : (
        <>
          <p className="matches-react-hint">Tell {partnerName} what you think. 😍 and 🥰 send them a notification.</p>
          <ul className="matches-react-list">
            {names.map((name) => {
              const current = reactions[name.name];
              return (
                <li key={name.name} className={`theme-${name.gender ?? "surprise"}`}>
                  <Link to={nameDetailPath(name.name, name.gender)} title={name.meaning} className="matches-react-name">
                    {name.name}
                  </Link>
                  <div className="matches-react-buttons" role="group" aria-label={`Your reaction to ${name.name}`}>
                    {REACTIONS.map((r) => (
                      <button
                        key={r.value}
                        type="button"
                        className="matches-react-button"
                        aria-pressed={current === r.value}
                        aria-label={r.label}
                        title={current === r.value ? `${r.label} (tap again to take it back)` : r.label}
                        onClick={() => void onReact(name.name, current === r.value ? null : r.value)}
                      >
                        {r.emoji}
                      </button>
                    ))}
                  </div>
                </li>
              );
            })}
          </ul>
        </>
      )}
    </div>
  );
}
