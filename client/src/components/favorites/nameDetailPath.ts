import type { NameGender } from "shared";

/**
 * Link to a name's detail page. Pass the gender when known so the page can color itself,
 * and `from` when the name is a modern take on another name, so the page can point back to it.
 */
export function nameDetailPath(name: string, gender?: NameGender, from?: string): string {
  const path = `/names/${encodeURIComponent(name)}`;
  const params = new URLSearchParams();
  if (gender) params.set("gender", gender);
  if (from) params.set("from", from);
  const query = params.toString();
  return query ? `${path}?${query}` : path;
}
