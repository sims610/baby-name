import { useEffect, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router";
import type { NameGender, NameInfo, NameModernization, NameRoot } from "shared";
import { ApiError } from "@/api/client";
import { useAuth } from "@/auth/useAuth";
import { useDemoMode } from "@/auth/useDemoMode";
import DemoModeToggle from "@/components/common/DemoModeToggle";
import Notice from "@/components/common/Notice";
import PageTopbar from "@/components/common/PageTopbar";
import { nameDetailPath } from "@/components/favorites/nameDetailPath";
import { SHORTLIST_SIZE, useNameLists } from "@/components/favorites/useNameLists";
import "@/components/favorites/NameCard.css";
import "./nameDetail.css";

const genderLabels: Record<NameGender | "any", string> = { boy: "♂ Boy", girl: "♀ Girl", any: "✦ Any" };

const isGender = (value: string | null | undefined): value is NameGender => value === "boy" || value === "girl";

const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Route-level page for `/names/:name`: one name's story, and what you've decided about it. */
export default function NameDetailView() {
  const { name: rawName = "" } = useParams();
  const [searchParams] = useSearchParams();
  const { user, authRequest } = useAuth();
  const [demoMode, setDemoMode] = useDemoMode();
  const lists = useNameLists(demoMode);

  const [info, setInfo] = useState<NameInfo | null>(null);
  const [infoState, setInfoState] = useState<"loading" | "found" | "unknown" | "error">("loading");
  const [roots, setRoots] = useState<NameRoot[]>([]);
  const [modernizations, setModernizations] = useState<NameModernization[]>([]);
  const [modernState, setModernState] = useState<"loading" | "found" | "unavailable" | "variant">("loading");
  const [lastName, setLastName] = useState(() => {
    const parts = user?.name.trim().split(/\s+/) ?? [];
    return parts.length > 1 ? parts[parts.length - 1] : "";
  });

  const saved = lists.favorites.find((f) => sameName(f.name, rawName));
  // The name this one is a modern take on: remembered with the favorite, or passed along by the link
  // from the original's page so it works before the modern version is saved.
  const fromParam = searchParams.get("from");
  const original = saved?.variantOf ?? (fromParam && !sameName(fromParam, rawName) ? fromParam : undefined);
  // Until the favorites have loaded we can't tell whether this name was saved as a modern take.
  const listsReady = !lists.loading;

  useEffect(() => {
    const controller = new AbortController();
    setInfoState("loading");
    authRequest<NameInfo>(`/name/info/${encodeURIComponent(rawName)}`, { signal: controller.signal })
      .then((data) => {
        setInfo(data);
        setInfoState("found");
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setInfo(null);
        // 400: not a name we can look up; 503: the lookup is busy. Both read as "don't know it yet".
        setInfoState(err instanceof ApiError && [400, 404, 503].includes(err.status) ? "unknown" : "error");
      });
    return () => controller.abort();
  }, [authRequest, rawName]);

  // Modern versions of this name. A name that is itself a modern take is never modernized again:
  // no request is made, and the card points back to the original instead.
  useEffect(() => {
    if (original) {
      setModernizations([]);
      setModernState("variant");
      return;
    }
    setModernState("loading");
    if (!listsReady) return;
    const controller = new AbortController();
    authRequest<{ modernizations: NameModernization[] }>(`/name/modernizations/${encodeURIComponent(rawName)}`, {
      signal: controller.signal,
    })
      .then((data) => {
        setModernizations(data.modernizations);
        setModernState(data.modernizations.length > 0 ? "found" : "unavailable");
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setModernizations([]);
        setModernState("unavailable");
      });
    return () => controller.abort();
  }, [authRequest, rawName, original, listsReady]);

  // Ancestors who had this name (or, for a modern take, the original name). Quietly empty when
  // the tree can't be read (e.g. no WikiTree sign-in or imported tree).
  const rootsName = original ?? rawName;
  useEffect(() => {
    const controller = new AbortController();
    const source = demoMode ? "demo" : "wikitree";
    authRequest<{ roots: NameRoot[] }>(`/name/roots/${encodeURIComponent(rootsName)}?source=${source}`, {
      signal: controller.signal,
    })
      .then((data) => setRoots(data.roots))
      .catch(() => {
        if (!controller.signal.aborted) setRoots([]);
      });
    return () => controller.abort();
  }, [authRequest, rootsName, demoMode]);

  const name = saved?.name ?? info?.name ?? rawName;
  const queryGender = searchParams.get("gender");
  const gender = saved?.gender ?? (isGender(queryGender) ? queryGender : undefined);
  const origin = info?.origin ?? saved?.origin;
  const meaning = info?.meaning ?? saved?.meaning;

  const favorite = lists.isFavorite(name);
  const rank = lists.shortlist.findIndex((n) => n.toLowerCase() === name.toLowerCase()) + 1;
  const shortlistFull = lists.shortlist.length >= SHORTLIST_SIZE;
  const theme = gender ?? "surprise";

  const status =
    rank > 0
      ? `♥ In your favorites · ★ #${rank} in your top ${SHORTLIST_SIZE}`
      : favorite
        ? "♥ In your favorites"
        : "Not saved yet";

  const fullName = `${name}${lastName.trim() ? ` ${lastName.trim()}` : ""}`;
  const initials = fullName
    .split(/\s+/)
    .map((part) => part[0]?.toUpperCase())
    .join(".");

  return (
    <main className="name-detail-page">
      <title>{`${name} | LittleRoots`}</title>
      <div className="name-detail-container">
        <PageTopbar
          trail={[{ to: "/favorites", label: "Favorites" }]}
          current={{ to: nameDetailPath(name, gender), label: name }}
        >
          <DemoModeToggle on={demoMode} onChange={setDemoMode} hint="Sample favorites to explore" />
        </PageTopbar>

        {lists.actionError && (
          <div className="name-detail-notice">
            <Notice variant="error">{lists.actionError}</Notice>
          </div>
        )}

        <div className="name-detail-layout">
          <section className={`name-detail-hero theme-${theme}`} aria-label={`${name} at a glance`}>
            <span className="name-detail-gender">{genderLabels[gender ?? "any"]}</span>
            <h1>{name}</h1>
            {origin && <p className="name-detail-origin">{origin}</p>}
            <p className="name-detail-status">{status}</p>

            {original && (
              <p className="name-detail-variant-of">
                A modern take on <Link to={nameDetailPath(original, gender)}>{original}</Link>
              </p>
            )}

            {roots.length > 0 && (
              <div className="name-detail-roots">
                <span className="name-detail-roots-label">
                  {roots.every((root) => root.fromPartner)
                    ? "From your partner's family tree"
                    : roots.some((root) => root.fromPartner)
                      ? "From both of your family trees"
                      : "From your family tree"}
                </span>
                <ul>
                  {roots.map((root) => (
                    <li key={`${root.fullName}-${root.relation}-${root.fromPartner ? "partner" : "you"}`}>
                      <strong>{root.fullName}</strong>
                      <span>
                        {root.fromPartner ? "Your partner's" : "Your"} {root.relation}
                        {root.birthYear ? ` · born ${root.birthYear}` : ""}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            <div className="name-detail-actions">
              <button
                type="button"
                className="name-action"
                aria-pressed={favorite}
                onClick={() =>
                  favorite
                    ? lists.removeFavorite(name)
                    : lists.addFavorite({ name, gender, origin, meaning, ...(original ? { variantOf: original } : {}) })
                }
              >
                <span aria-hidden="true">{favorite ? "♥" : "♡"}</span> {favorite ? "Saved" : "Save to favorites"}
              </button>
              {favorite && (
                <button
                  type="button"
                  className="name-action"
                  aria-pressed={rank > 0}
                  disabled={rank === 0 && shortlistFull}
                  title={rank === 0 && shortlistFull ? `Your top ${SHORTLIST_SIZE} is full` : undefined}
                  onClick={() => lists.toggleShortlist(name)}
                >
                  <span aria-hidden="true">{rank > 0 ? "★" : "☆"}</span> Top {SHORTLIST_SIZE}
                </button>
              )}
            </div>
          </section>

          <div className="name-detail-side">
            <section className="name-detail-card" aria-labelledby="name-story-title">
              <h2 id="name-story-title">The story behind {name}</h2>
              {infoState === "loading" && !meaning ? (
                <p className="name-detail-muted" role="status">
                  Looking up this name…
                </p>
              ) : origin || meaning ? (
                <dl className="name-detail-facts">
                  {origin && (
                    <>
                      <dt>Origin</dt>
                      <dd>{origin}</dd>
                    </>
                  )}
                  {meaning && (
                    <>
                      <dt>Meaning</dt>
                      <dd>{meaning}</dd>
                    </>
                  )}
                </dl>
              ) : (
                <p className="name-detail-muted">
                  {infoState === "error"
                    ? "We couldn't look up this name right now. Please try again."
                    : "We don't know this name's story yet."}
                </p>
              )}
            </section>

            <section className={`name-detail-card theme-${theme}`} aria-labelledby="name-modern-title">
              <h2 id="name-modern-title">Make it modern</h2>
              {modernState === "variant" && original ? (
                <p className="name-detail-muted">
                  {name} is already a modern take on{" "}
                  <Link to={nameDetailPath(original, gender)}>{original}</Link>. See {original}'s page for its other
                  modern versions.
                </p>
              ) : modernState === "loading" ? (
                <p className="name-detail-muted" role="status">
                  Dreaming up modern versions…
                </p>
              ) : modernState === "found" ? (
                <ul className="name-detail-modern">
                  {modernizations.map((modern) => {
                    const modernSaved = lists.isFavorite(modern.name);
                    return (
                      <li key={modern.name}>
                        <div>
                          <Link className="name-detail-modern-name" to={nameDetailPath(modern.name, gender, name)}>
                            {modern.name}
                          </Link>
                          <p>{modern.reason}</p>
                        </div>
                        <button
                          type="button"
                          className="name-action"
                          aria-pressed={modernSaved}
                          aria-label={modernSaved ? `Remove ${modern.name} from favorites` : `Save ${modern.name} to favorites`}
                          onClick={() =>
                            modernSaved
                              ? lists.removeFavorite(modern.name)
                              : lists.addFavorite({ name: modern.name, gender, variantOf: name })
                          }
                        >
                          <span aria-hidden="true">{modernSaved ? "♥" : "♡"}</span> {modernSaved ? "Saved" : "Save"}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              ) : (
                <p className="name-detail-muted">Modern versions aren't available right now.</p>
              )}
            </section>

            <section className="name-detail-card" aria-labelledby="name-try-title">
              <div className="name-detail-try-header">
                <h2 id="name-try-title">Say it out loud</h2>
                <label className="name-detail-field">
                  <span>Last name</span>
                  <input
                    type="text"
                    value={lastName}
                    placeholder="Add a last name"
                    autoComplete="family-name"
                    onChange={(e) => setLastName(e.target.value)}
                  />
                </label>
              </div>

              <div className={`name-detail-preview theme-${theme}`}>
                <p className="name-detail-print">{fullName}</p>
                <p className="name-detail-cursive">{fullName}</p>
                <p className="name-detail-initials">Initials · {initials}</p>
              </div>
            </section>
          </div>
        </div>
      </div>
    </main>
  );
}
