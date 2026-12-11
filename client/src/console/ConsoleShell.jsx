import { useEffect, useRef, useState } from "react";
import { Icon } from "./ConsoleUi.jsx";
import "../styles/console.css";

// The frame supervisors and admins work in on a laptop: a sidebar of screens,
// a top bar with who is signed in, and the screen itself. Layout only. Which
// screens exist, and what each one draws, is App.jsx's to say; what anyone may
// do on them is the server's.
//
// Its stylesheet is scoped under .console, the class only this frame's root
// carries, so a field worker's screens cannot pick up any of it.

const ROLE_LABEL = { supervisor: "Supervisor", admin: "Admin" };

function initials(name) {
  const words = (name ?? "").trim().split(/\s+/).filter(Boolean);
  return words
    .slice(0, 2)
    .map((word) => Array.from(word)[0])
    .join("")
    .toUpperCase();
}

/**
 * Who is signed in, their notification settings, and how they signed in. A
 * <details>, closed by a click elsewhere or Escape as a menu would be.
 */
function AccountMenu({ user, mode, children }) {
  const ref = useRef(null);

  useEffect(() => {
    const close = () => ref.current?.removeAttribute("open");
    const onPointer = (event) => {
      if (!ref.current?.contains(event.target)) close();
    };
    const onKey = (event) => {
      if (event.key === "Escape" && ref.current?.open) {
        close();
        ref.current.querySelector("summary")?.focus();
      }
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, []);

  const role = ROLE_LABEL[user.role] ?? user.role;
  return (
    <details className="console-account" ref={ref}>
      <summary aria-label={`Account: ${user.fullName}, ${role}`}>
        <span className="console-avatar" aria-hidden="true">
          {initials(user.fullName)}
        </span>
        <span className="console-account__text">
          <span className="console-account__name">{user.fullName}</span>
          <span className="console-account__role">{role}</span>
        </span>
      </summary>
      <div className="console-account__panel console-content">
        <p>
          Signed in as <strong>{user.fullName}</strong> ({user.role})
        </p>
        <p className="muted">
          Phone {user.phone} · via {mode}
        </p>
        {children}
      </div>
    </details>
  );
}

/**
 * @param {object}   props
 * @param {Array}    props.groups      [{ label, items: [{ id, label, icon }] }]
 * @param {string}   props.active      the id of the screen drawn now
 * @param {Function} props.onNavigate  (id) => void
 * @param {object}   props.user        the cached user: fullName, role, phone
 * @param {string}   props.mode        how this session began ("online", ...)
 * @param {boolean}  props.online      the browser's network hint, display only
 * @param {Function} props.onSignOut
 * @param {boolean}  props.busy
 * @param {*}        props.account     drawn inside the account menu
 */
export default function ConsoleShell({
  groups,
  active,
  onNavigate,
  user,
  mode,
  online,
  onSignOut,
  busy,
  account,
  children,
}) {
  // The sidebar is a drawer below tablet width (console.css); this is whether
  // that drawer is open. Ignored at desktop widths.
  const [navOpen, setNavOpen] = useState(false);
  const mainRef = useRef(null);
  const menuButtonRef = useRef(null);
  const activeLabel = groups.flatMap((group) => group.items).find((item) => item.id === active)?.label;

  function navigate(id) {
    setNavOpen(false);
    onNavigate(id);
    // A new screen starts at its top, and keyboard and screen reader users
    // land on it rather than staying in the sidebar.
    window.scrollTo({ top: 0 });
    mainRef.current?.focus({ preventScroll: true });
  }

  // An open drawer covers the page, so Escape closes it as it would a dialog
  // and returns focus to the button that opened it.
  useEffect(() => {
    if (!navOpen) return undefined;
    const onKey = (event) => {
      if (event.key !== "Escape") return;
      setNavOpen(false);
      menuButtonRef.current?.focus();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [navOpen]);

  return (
    <div className={`console${navOpen ? " is-nav-open" : ""}`}>
      <a className="console-skip" href="#console-main">
        Skip to content
      </a>

      <aside className="console-sidebar" id="console-sidebar" aria-label="Console">
        <div className="console-brand">
          <span className="console-brand__mark">
            <Icon name="bridge" className="console-nav__icon" />
          </span>
          <span>
            <span className="console-brand__name">Setu</span>
            <span className="console-brand__sub">Supervisor console</span>
          </span>
        </div>

        <nav className="console-nav" aria-label="Screens">
          {groups.map((group) => (
            <div key={group.label}>
              <p className="console-nav__group-label" id={`nav-${group.label}`}>
                {group.label}
              </p>
              <ul className="console-nav__list" aria-labelledby={`nav-${group.label}`}>
                {group.items.map((item) => (
                  <li key={item.id}>
                    <button
                      type="button"
                      className="console-nav__link"
                      aria-current={item.id === active ? "page" : undefined}
                      onClick={() => navigate(item.id)}
                    >
                      <Icon name={item.icon} className="console-nav__icon" />
                      {item.label}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </nav>

        <p className="console-sidebar__footer">Decisions here are made on the server and need a connection.</p>
      </aside>

      <button
        type="button"
        className="console-scrim"
        aria-label="Close menu"
        tabIndex={-1}
        onClick={() => setNavOpen(false)}
      />

      <header className="console-topbar">
        <button
          type="button"
          className="btn btn--ghost btn--sm console-menu-button"
          ref={menuButtonRef}
          aria-controls="console-sidebar"
          aria-expanded={navOpen}
          onClick={() => setNavOpen((open) => !open)}
        >
          <Icon name="menu" className="btn__icon" />
          Menu
        </button>
        <div className="console-topbar__crumbs">
          <span className="console-topbar__app">Setu</span>
          <span className="console-topbar__sep" aria-hidden="true">
            /
          </span>
          <span className="console-topbar__page">{activeLabel}</span>
        </div>

        <div className="console-topbar__end">
          {/* A hint, as everywhere in the app: "online" means a network
              interface is up, not that the server answers. */}
          <span className={`status-pill${online ? " status-pill--online" : ""}`}>
            {online ? "Online" : "Offline"}
          </span>
          <AccountMenu user={user} mode={mode}>
            {account}
          </AccountMenu>
          <button type="button" className="btn btn--ghost btn--sm" onClick={onSignOut} disabled={busy}>
            <Icon name="signOut" className="btn__icon" />
            Sign out
          </button>
        </div>
      </header>

      <main className="console-main" id="console-main" ref={mainRef} tabIndex={-1}>
        <div className="console-main__inner">{children}</div>
      </main>
    </div>
  );
}
