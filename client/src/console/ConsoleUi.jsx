// Small pieces every console screen draws the same way: the page header, a
// list's empty, loading and error states, and the icons.
//
// Imported by ConsoleShell.jsx, which the app shell imports, so this module is
// part of the main chunk and the lazy screens share it from there. Imported
// only by the lazy screens, the bundler would give it a chunk of its own,
// named after this file, and precache it on every phone (see CLAUDE.md,
// Conventions).

// Drawn here rather than downloaded: the console works offline, and an icon
// font or sprite would be one more file to cache.
const PATHS = {
  bridge: (
    <>
      <path d="M3 17h18" />
      <path d="M4.5 17v-5a7.5 7.5 0 0 1 15 0v5" />
      <path d="M9 17v-4.5M12 17v-5.5M15 17v-4.5" />
    </>
  ),
  dashboard: (
    <>
      <rect x="3.5" y="3.5" width="7" height="8.5" rx="1.5" />
      <rect x="13.5" y="3.5" width="7" height="5" rx="1.5" />
      <rect x="13.5" y="11.5" width="7" height="9" rx="1.5" />
      <rect x="3.5" y="15" width="7" height="5.5" rx="1.5" />
    </>
  ),
  reviews: (
    <>
      <rect x="4.5" y="3.5" width="15" height="17" rx="2" />
      <path d="m8.5 12.5 2.5 2.5 4.5-5" />
    </>
  ),
  conflicts: (
    <>
      <circle cx="6.5" cy="6" r="2.5" />
      <circle cx="17.5" cy="18" r="2.5" />
      <path d="M6.5 8.5V12a4 4 0 0 0 4 4H15" />
      <path d="m13 13.5 2.5 2.5-2.5 2.5" />
    </>
  ),
  duplicates: (
    <>
      <rect x="8.5" y="8.5" width="12" height="12" rx="2" />
      <path d="M15.5 8.5V6a2 2 0 0 0-2-2h-7.5a2 2 0 0 0-2 2v7.5a2 2 0 0 0 2 2h2.5" />
    </>
  ),
  records: (
    <>
      <path d="M3.5 10.5 12 4l8.5 6.5" />
      <path d="M5.5 9v11h13V9" />
      <path d="M10 20v-5h4v5" />
    </>
  ),
  users: (
    <>
      <circle cx="9" cy="8" r="3.5" />
      <path d="M2.5 20a6.5 6.5 0 0 1 13 0" />
      <path d="M16 4.5a3.5 3.5 0 0 1 0 7" />
      <path d="M18 14.3a6.5 6.5 0 0 1 3.5 5.7" />
    </>
  ),
  forms: (
    <>
      <path d="M14 3.5H6.5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2V9z" />
      <path d="M14 3.5V9h5.5" />
      <path d="M8.5 13h7M8.5 16.5h4.5" />
    </>
  ),
  log: (
    <>
      <path d="M12 3 5 6v5.5c0 4.4 3 8.1 7 9.5 4-1.4 7-5.1 7-9.5V6z" />
      <path d="m9 12 2 2 4-4" />
    </>
  ),
  menu: <path d="M4 6.5h16M4 12h16M4 17.5h16" />,
  signOut: (
    <>
      <path d="M14.5 4H18a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3.5" />
      <path d="m9.5 16-4-4 4-4" />
      <path d="M5.5 12h10" />
    </>
  ),
  refresh: (
    <>
      <path d="M19.5 11.5a7.5 7.5 0 1 0-2.2 5.3" />
      <path d="M19.5 4.5v7h-7" />
    </>
  ),
  inbox: (
    <>
      <path d="M3.5 13h5l1.5 3h4l1.5-3h5" />
      <path d="M6 5h12l2.5 8v5.5a1.5 1.5 0 0 1-1.5 1.5H5a1.5 1.5 0 0 1-1.5-1.5V13z" />
    </>
  ),
  alert: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 7.5V13M12 16.5v.01" />
    </>
  ),
  offline: (
    <>
      <path d="m3.5 3.5 17 17" />
      <path d="M8.5 16a5 5 0 0 1 6.2-.6" />
      <path d="M5 12.3a10 10 0 0 1 4.2-2.2M14.5 10.2a10 10 0 0 1 4.5 2.1" />
      <path d="M12 19.5v.01" />
    </>
  ),
};

/** A line icon, decorative: whatever it marks must also say so in words. */
export function Icon({ name, className = "" }) {
  return (
    <svg
      className={className}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {PATHS[name]}
    </svg>
  );
}

/**
 * A screen's title, what it is for, and its main actions on the right.
 * `onlineOnly` marks the screens that never work offline, as each one's
 * description also says.
 */
export function PageHeader({ title, description, actions, onlineOnly = false }) {
  return (
    <header className="page-header">
      <div className="page-header__text">
        <div className="page-header__title">
          <h1>{title}</h1>
          {onlineOnly && <span className="chip chip--accent chip--plain">Online only</span>}
        </div>
        {description && <p className="page-header__desc">{description}</p>}
      </div>
      {actions && <div className="page-header__actions">{actions}</div>}
    </header>
  );
}

const STATE_ICON = { empty: "inbox", error: "alert", offline: "offline" };

/**
 * What a list or panel shows when it has nothing to show: still loading,
 * empty, failed, or offline. An error is announced at once; loading politely.
 */
export function StateMessage({ tone = "empty", title, children, action }) {
  const role = tone === "error" || tone === "offline" ? "alert" : tone === "loading" ? "status" : undefined;
  return (
    <div className={`state state--${tone}`} role={role}>
      <div className="state__icon">
        {tone === "loading" ? <div className="spinner" /> : <Icon name={STATE_ICON[tone]} />}
      </div>
      <p className="state__title">{title}</p>
      {children && <p className="state__text">{children}</p>}
      {action}
    </div>
  );
}
