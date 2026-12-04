import { useEffect, useId, useRef, useState, type SubmitEvent } from "react";
import { Link, NavLink, useLocation, useNavigate } from "react-router";
import { CHANGE_PASSWORD_PAGE_PATH, LOGIN_PATH, isLinkVisible } from "@/auth/config";
import type { User } from "shared";
import { useAuth } from "@/auth/useAuth";
import type { LoginLocationState } from "@/components/session/IdleSessionManager";

// Members-only links (see MEMBERS_ONLY_PATHS) are hidden until someone signs in.
const NAV_LINKS = [
  { to: "/", label: "Home" },
  { to: "/discover", label: "Discover" },
  { to: "/favorites", label: "Favorites" },
  { to: "/matches", label: "Matches" },
  { to: "/about", label: "About" },
];

export default function Header() {
  const { user } = useAuth();
  const navigate = useNavigate();
  const [query, setQuery] = useState("");
  const [navOpen, setNavOpen] = useState(false);
  const navId = useId();
  const headerMainRef = useRef<HTMLDivElement>(null);
  const navToggleRef = useRef<HTMLButtonElement>(null);
  const { pathname, search } = useLocation();

  // Close the phone menu whenever the page changes.
  useEffect(() => {
    setNavOpen(false);
  }, [pathname, search]);

  // While the phone menu is open: close on a tap outside the header or Escape.
  useEffect(() => {
    if (!navOpen) {
      return;
    }

    const handlePointerDown = (event: PointerEvent) => {
      if (!headerMainRef.current?.contains(event.target as Node)) {
        setNavOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setNavOpen(false);
        navToggleRef.current?.focus();
      }
    };

    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [navOpen]);

  // Opens the search page. Signed-out visitors are sent to log in first.
  function handleSubmit(e: SubmitEvent<HTMLFormElement>) {
    e.preventDefault();
    const q = query.trim();
    if (!q) return;
    navigate(`/search?q=${encodeURIComponent(q)}`);
    setQuery("");
  }

  return (
    <header className="site-header">
      <div className="site-header__top">
        {user ? (
          <UserMenu user={user} />
        ) : (
          <>
            <Link to="/login">Login</Link>
            <Link to="/register">Register</Link>
          </>
        )}
      </div>

      <div className="site-header__main" ref={headerMainRef}>
        <Link to="/" className="site-header__logo">
          <img src={`${import.meta.env.BASE_URL}LittleRoots_Logo_Title.png`} alt="LittleRoots" />
        </Link>

        <nav
          id={navId}
          className={`site-header__nav${navOpen ? " site-header__nav--open" : ""}`}
          aria-label="Main"
        >
          {NAV_LINKS.filter(({ to }) => isLinkVisible(to, Boolean(user))).map(({ to, label }) => (
            <NavLink key={to} to={to} end={to === "/"} onClick={() => setNavOpen(false)}>
              {label}
            </NavLink>
          ))}
        </nav>

        <form className="site-header__search" role="search" onSubmit={handleSubmit}>
          <input
            type="search"
            placeholder="Search"
            aria-label="Search names"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <button type="submit" aria-label="Search">
            <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">
              <circle cx="11" cy="11" r="7" fill="none" stroke="currentColor" strokeWidth="2.5" />
              <line x1="16.5" y1="16.5" x2="21" y2="21" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" />
            </svg>
          </button>
        </form>

        {/* Phones only (shown by CSS): the three-line button that opens the nav. */}
        <button
          ref={navToggleRef}
          type="button"
          className="site-header__menu-toggle"
          aria-expanded={navOpen}
          aria-controls={navId}
          aria-label={navOpen ? "Close menu" : "Open menu"}
          onClick={() => setNavOpen((prev) => !prev)}
        >
          <svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true">
            <line className="menu-toggle__line menu-toggle__line--top" x1="4" y1="6" x2="20" y2="6" />
            <line className="menu-toggle__line menu-toggle__line--middle" x1="4" y1="12" x2="20" y2="12" />
            <line className="menu-toggle__line menu-toggle__line--bottom" x1="4" y1="18" x2="20" y2="18" />
          </svg>
        </button>
      </div>
    </header>
  );
}

/** The signed-in user's first name, which opens a dropdown with Dashboard and Log out. */
function UserMenu({ user }: { user: User }) {
  const { signOut } = useAuth();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const firstItemRef = useRef<HTMLAnchorElement>(null);
  const menuId = useId();
  const firstName = user.name.trim().split(/\s+/)[0];

  // While open: focus the first item, and close on a click outside or Escape.
  useEffect(() => {
    if (!open) {
      return;
    }
    firstItemRef.current?.focus();

    const handlePointerDown = (event: PointerEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
        triggerRef.current?.focus();
      }
    };

    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [open]);

  function handleLogOut() {
    setOpen(false);
    void signOut({ stopNotifications: true });
    const state: LoginLocationState = { reason: "signed-out" };
    navigate(LOGIN_PATH, { replace: true, state });
  }

  return (
    <div className="user-menu" ref={menuRef}>
      <button
        ref={triggerRef}
        type="button"
        className="user-menu__trigger"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={menuId}
        onClick={() => setOpen((prev) => !prev)}
      >
        <span className="user-menu__name">{firstName}</span>
        <svg viewBox="0 0 24 24" width="12" height="12" aria-hidden="true">
          <path d="M6 9l6 6 6-6" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>

      {open && (
        <div id={menuId} className="user-menu__dropdown" role="menu">
          <div className="user-menu__info">
            <p className="user-menu__full-name">{user.name}</p>
            <p className="user-menu__email">{user.email}</p>
          </div>
          <Link
            ref={firstItemRef}
            to="/dashboard"
            role="menuitem"
            className="user-menu__item"
            onClick={() => setOpen(false)}
          >
            Dashboard
          </Link>
          <Link
            to={CHANGE_PASSWORD_PAGE_PATH}
            role="menuitem"
            className="user-menu__item"
            onClick={() => setOpen(false)}
          >
            Change password
          </Link>
          <button type="button" role="menuitem" className="user-menu__item" onClick={handleLogOut}>
            Log out
          </button>
        </div>
      )}
    </div>
  );
}
