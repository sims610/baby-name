import { useEffect, useState } from "react";
import type { NameInfo } from "shared";
import { ApiError } from "@/api/client";
import { useAuth } from "@/auth/useAuth";

// Meanings asked for during this page load, keyed by lowercase name, shared by every
// card. A name the server doesn't know (404) is remembered as null so we don't keep
// asking; other failures (like a busy lookup service) are forgotten so we try again later.
const meanings = new Map<string, Promise<NameInfo | null>>();

function isKnown(value: string | undefined): value is string {
  return !!value && value !== "Unknown";
}

/**
 * The origin and meaning of `name`. When the card already has them (`origin` and
 * `meaning` set and not "Unknown"), those are returned as they are. Otherwise the
 * server is asked once (it looks the name up and saves it); until it answers, or if
 * it can't, the values passed in are returned, so cards look exactly as they do without this.
 */
export function useNameMeaning(
  name: string,
  origin: string | undefined,
  meaning: string | undefined,
): { origin: string | undefined; meaning: string | undefined } {
  const { authRequest } = useAuth();
  const known = isKnown(origin) || isKnown(meaning);
  const [found, setFound] = useState<{ name: string; info: NameInfo } | null>(null);

  useEffect(() => {
    if (known || !name) return;
    let active = true;
    const key = name.toLowerCase();
    let request = meanings.get(key);
    if (!request) {
      request = authRequest<NameInfo>(`/name/info/${encodeURIComponent(name)}`).catch((err: unknown) => {
        if (err instanceof ApiError && (err.status === 404 || err.status === 400)) return null;
        meanings.delete(key);
        throw err;
      });
      meanings.set(key, request);
    }
    request.then(
      (info) => active && info && setFound({ name, info }),
      () => {
        // Leave the card as it is; the next time it shows, we ask again.
      },
    );
    return () => {
      active = false;
    };
  }, [authRequest, name, known]);

  if (known || !found || found.name !== name) {
    return { origin, meaning };
  }
  return { origin: found.info.origin, meaning: found.info.meaning };
}
