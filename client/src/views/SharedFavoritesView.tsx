import { useEffect, useState } from "react";
import { Link, useParams } from "react-router";
import type { FavoriteName, SharedFavorites } from "shared";
import { apiRequest, ApiError } from "@/api/client";
import { HOME_PATH } from "@/auth/config";
import { useAuth } from "@/auth/useAuth";
import "./sharedFavorites.css";

type State =
  | { status: "loading" }
  | { status: "unavailable" }
  | { status: "error"; message: string }
  | { status: "ready"; shared: SharedFavorites };

/** Route-level page for `/shared/:token`: someone's favorites, open to anyone with the link. */
export default function SharedFavoritesView() {
  const { token = "" } = useParams();
  const { isAuthenticated } = useAuth();
  const [state, setState] = useState<State>({ status: "loading" });

  useEffect(() => {
    const controller = new AbortController();
    setState({ status: "loading" });
    apiRequest<SharedFavorites>(`/share/${encodeURIComponent(token)}`, { signal: controller.signal })
      .then((shared) => setState({ status: "ready", shared }))
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        if (err instanceof ApiError && err.status === 404) {
          setState({ status: "unavailable" });
        } else {
          setState({ status: "error", message: "We couldn't load these names. Please try again in a moment." });
        }
      });
    return () => controller.abort();
  }, [token]);

  if (state.status === "loading") {
    return (
      <main className="shared-page">
        <title>Shared names | LittleRoots</title>
        <p className="shared-muted shared-center" role="status">
          Gathering the names…
        </p>
      </main>
    );
  }

  if (state.status !== "ready") {
    return (
      <main className="shared-page">
        <title>Link unavailable | LittleRoots</title>
        <section className="shared-container shared-center">
          <h1>{state.status === "unavailable" ? "This list isn't shared anymore" : "Something went wrong"}</h1>
          <p className="shared-muted">
            {state.status === "unavailable"
              ? "The link may be old, or its owner made their favorites private. Ask them for a new link."
              : state.message}
          </p>
          <Link to={HOME_PATH} className="shared-btn theme-default">
            Go to LittleRoots
          </Link>
        </section>
      </main>
    );
  }

  const { name, favorites, shortlist } = state.shared;
  const byName = new Map(favorites.map((f) => [f.name.toLowerCase(), f]));
  const picks = shortlist.map((pick) => byName.get(pick.toLowerCase()) ?? { name: pick });
  const owner = name || "Someone";

  return (
    <main className="shared-page">
      <title>{`${owner}'s favorite names | LittleRoots`}</title>
      <div className="shared-container">
        <header className="shared-heading">
          <span className="shared-eyebrow">SHARED WITH YOU</span>
          <h1>{owner}'s favorite names</h1>
          <p>
            {favorites.length === 0
              ? `${owner} hasn't saved any names yet. Check back soon.`
              : `${favorites.length} ${favorites.length === 1 ? "name" : "names"} ${owner} loves so far.`}
          </p>
        </header>

        {picks.length > 0 && (
          <section className="shared-section" aria-labelledby="shared-picks-title">
            <h2 id="shared-picks-title">Top picks</h2>
            <ol className="shared-picks">
              {picks.map((pick, index) => (
                <li key={pick.name} className={`shared-pick ${themeClass(pick)}`}>
                  <span className="shared-pick-rank" aria-hidden="true">
                    {index + 1}
                  </span>
                  <strong>{pick.name}</strong>
                  {pick.gender && <span className="shared-pick-gender">{pick.gender}</span>}
                </li>
              ))}
            </ol>
          </section>
        )}

        {favorites.length > 0 && (
          <section className="shared-section" aria-labelledby="shared-all-title">
            <h2 id="shared-all-title">All favorites</h2>
            <ul className="shared-chips">
              {favorites.map((favorite) => (
                <li key={favorite.name} className={themeClass(favorite)}>
                  ♥ {favorite.name}
                </li>
              ))}
            </ul>
          </section>
        )}

        {!isAuthenticated && (
          <section className="shared-cta theme-default">
            <h2>Looking for a name of your own?</h2>
            <p>LittleRoots finds baby names in your family tree.</p>
            <Link to="/register" className="shared-btn theme-default">
              Get started <span aria-hidden="true">→</span>
            </Link>
          </section>
        )}
      </div>
    </main>
  );
}

function themeClass(favorite: FavoriteName): string {
  return `theme-${favorite.gender ?? "surprise"}`;
}
