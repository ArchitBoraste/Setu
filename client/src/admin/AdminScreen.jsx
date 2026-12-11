import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import { NetworkError } from "../lib/api.js";
import { normalisePhoneInput } from "../lib/phone.js";
import { shortTime } from "../lib/time.js";
import {
  createArea,
  createUser,
  listAreas,
  listUsers,
  renameArea,
  setAreaBbox,
  resetPassword,
  updateUser,
} from "./adminService.js";
import { BBOX_FIELDS, bboxToForm, formToBbox, mapPackCommand } from "./mapPackCommand.js";
import { OFFLINE_MESSAGE, describe } from "./adminUi.js";
import FormsPanel from "./FormsPanel.jsx";
import { Icon, PageHeader, StateMessage } from "../console/ConsoleUi.jsx";

// Admin in the supervisor console (styles/console.css): users, areas and
// forms. The sidebar opens it at one of two views, "people" (users and areas)
// or "forms".
//
// Drawn only for admins — a choice about what to RENDER. What keeps anyone else
// out is the server: every /api/admin route checks the role in the verified
// token and then asks the database whether the caller is still an active admin.

const ROLE_LABELS = {
  field_worker: "Field worker",
  supervisor: "Supervisor",
  admin: "Admin",
};

const ROLES = Object.keys(ROLE_LABELS);

const ROLE_CHIP = {
  field_worker: "chip chip--plain",
  supervisor: "chip chip--plain chip--duplicate",
  admin: "chip chip--plain chip--accent",
};

const VIEW_HEADER = {
  people: {
    title: "Users & areas",
    description:
      "Who can sign in, their role and area, and the villages or wards records are filed under. Changes are made on the server straight away, so this needs a connection.",
  },
  forms: {
    title: "Forms",
    description:
      "Each change to a form is a new version. Records keep the version they were captured with, so old records stay readable and editable after a form changes. Needs a connection.",
  },
};

// Which form or card an action came from, so its outcome is drawn there.
const NEW_USER = "user:new";
const NEW_AREA = "area:new";
const userSource = (id) => `user:${id}`;
const areaSource = (id) => `area:${id}`;

/**
 * The outcome of a change, drawn beside the form or card that made it.
 *
 * It used to sit once at the top of the section. For a card further down the
 * list that was a screen or more above the button, so an admin pressed Save and
 * saw nothing happen — success or refusal alike.
 *
 * An error is role="alert", announced at once; a success is role="status",
 * announced politely. Scrolled to "nearest", which does nothing when the
 * message is already in view and otherwise brings it just inside the edge,
 * for the case where the card shrank (a form closing) as the message arrived.
 */
function Notice({ notice, source }) {
  const ref = useRef(null);
  const shown = notice?.source === source ? notice : null;

  useEffect(() => {
    if (shown) ref.current?.scrollIntoView({ block: "nearest" });
  }, [shown]);

  if (!shown) return null;
  return (
    <p ref={ref} role={shown.tone === "warn" ? "alert" : "status"} className={`notice notice--${shown.tone}`}>
      {shown.text}
    </p>
  );
}

// ---------------------------------------------------------------------------
// Users
// ---------------------------------------------------------------------------

function AreaSelect({ areas, value, onChange, disabled }) {
  return (
    <select value={value} onChange={onChange} disabled={disabled}>
      <option value="">Choose an area…</option>
      {areas.map((area) => (
        <option key={area.id} value={area.id}>
          {area.name}
        </option>
      ))}
    </select>
  );
}

const EMPTY_USER = { fullName: "", phone: "", role: "field_worker", areaId: "", password: "" };

function CreateUserForm({ areas, busy, notice, onCreate }) {
  const [form, setForm] = useState(EMPTY_USER);
  const set = (field) => (event) => setForm((f) => ({ ...f, [field]: event.target.value }));
  const isWorker = form.role === "field_worker";

  async function handleSubmit(event) {
    event.preventDefault();
    const created = await onCreate({
      fullName: form.fullName,
      // The same conversion the sign-in screen applies, so an admin typing on
      // a Marathi keyboard creates the account the worker will sign in to.
      phone: normalisePhoneInput(form.phone),
      role: form.role,
      // Only a field worker has an area; the server refuses one on anybody else.
      areaId: isWorker ? form.areaId || null : null,
      password: form.password,
    });
    if (created) setForm(EMPTY_USER);
  }

  return (
    <form className="card" onSubmit={handleSubmit} aria-labelledby="admin-add-user">
      <div className="card__header">
        <h2 className="card__title" id="admin-add-user">
          Add a user
        </h2>
      </div>
      <div className="card__body">
        <div className="form-grid">
          <label className="form-field">
            Full name
            <input value={form.fullName} onChange={set("fullName")} required />
          </label>
          <label className="form-field">
            Phone (their sign-in)
            {/* autoComplete off: this is someone else's number. type="tel" alone
                invites the browser to offer the admin's own. */}
            <input
              type="tel"
              inputMode="numeric"
              autoComplete="off"
              value={form.phone}
              onChange={set("phone")}
              required
            />
          </label>
          <label className="form-field">
            Role
            <select value={form.role} onChange={set("role")}>
              {ROLES.map((role) => (
                <option key={role} value={role}>
                  {ROLE_LABELS[role]}
                </option>
              ))}
            </select>
          </label>
          {isWorker && (
            <label className="form-field">
              Area
              <AreaSelect areas={areas} value={form.areaId} onChange={set("areaId")} />
            </label>
          )}
          <label className="form-field">
            Initial password
            <span className="form-field__hint">At least 8 characters</span>
            <input
              type="password"
              autoComplete="new-password"
              value={form.password}
              onChange={set("password")}
              required
            />
          </label>
        </div>
        <div className="form-actions">
          <button type="submit" className="btn btn--primary" disabled={busy}>
            {busy ? "Saving…" : "Add user"}
          </button>
        </div>
        <Notice notice={notice} source={NEW_USER} />
      </div>
    </form>
  );
}

/**
 * The fields that differ from what is stored — and only those.
 *
 * A role is always sent with its area, because the two are judged together
 * (a field worker needs one, nobody else may have one). A rename alone sends
 * neither, so a worker from before areas can still be renamed.
 */
function changedFields(user, form) {
  const changes = {};
  if (form.fullName !== user.fullName) changes.fullName = form.fullName;
  const areaId = form.role === "field_worker" ? form.areaId || null : null;
  if (form.role !== user.role) {
    changes.role = form.role;
    changes.areaId = areaId;
  } else if (areaId !== user.areaId) {
    changes.areaId = areaId;
  }
  return changes;
}

function EditUserForm({ user, areas, isSelf, busy, onSave, onCancel }) {
  const [form, setForm] = useState({
    fullName: user.fullName,
    role: user.role,
    areaId: user.areaId ?? "",
  });
  const set = (field) => (event) => setForm((f) => ({ ...f, [field]: event.target.value }));
  const isWorker = form.role === "field_worker";
  const movingArea = user.role === "field_worker" && isWorker && (form.areaId || null) !== user.areaId;

  return (
    <form
      className="stack"
      onSubmit={(event) => {
        event.preventDefault();
        onSave(changedFields(user, form));
      }}
    >
      <div className="form-grid">
        <label className="form-field">
          Full name
          <input value={form.fullName} onChange={set("fullName")} required />
        </label>
        <label className="form-field">
          Role
          {/* The server refuses an admin demoting themselves; disabling it here
              only saves them the round trip. */}
          <select value={form.role} onChange={set("role")} disabled={isSelf}>
            {ROLES.map((role) => (
              <option key={role} value={role}>
                {ROLE_LABELS[role]}
              </option>
            ))}
          </select>
        </label>
        {isWorker && (
          <label className="form-field">
            Area
            <AreaSelect areas={areas} value={form.areaId} onChange={set("areaId")} />
          </label>
        )}
      </div>
      {movingArea && user.areaId && (
        <p className="notice notice--warn">
          {/* The procedure, not just the consequence, because nothing on the
              phone cleans up after a reassignment yet. See "Reassigning a worker
              to another area" in docs/design/household-move.md. */}
          Before saving, ask the worker to sync. After saving, they must use
          &apos;Remove account from device&apos; and sign in again online, otherwise
          old-area households stay on their phone and unsent edits to them get stuck.
        </p>
      )}
      <div className="form-actions">
        <button type="submit" className="btn btn--primary" disabled={busy}>
          {busy ? "Saving…" : "Save"}
        </button>
        <button type="button" className="btn" onClick={onCancel} disabled={busy}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function ResetPasswordForm({ busy, onReset, onCancel }) {
  const [password, setPassword] = useState("");
  return (
    <form
      className="stack"
      onSubmit={(event) => {
        event.preventDefault();
        onReset(password);
      }}
    >
      <div className="form-grid">
        <label className="form-field">
          New password
          <span className="form-field__hint">At least 8 characters</span>
          <input
            type="password"
            autoComplete="new-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
          />
        </label>
      </div>
      <p className="muted">
        Every session they have is signed out. A phone they already signed in on still opens
        offline with the old password until they next sign in online.
      </p>
      <div className="form-actions">
        <button type="submit" className="btn btn--primary" disabled={busy}>
          {busy ? "Saving…" : "Set password"}
        </button>
        <button type="button" className="btn" onClick={onCancel} disabled={busy}>
          Cancel
        </button>
      </div>
    </form>
  );
}

const USER_COLUMNS = 7;

/** One user: a row of the table, and the panel it opens below it. */
function UserRows({ user, areas, isSelf, busy, notice, onUpdate, onResetPassword }) {
  // One panel open at a time: "edit", "password", "deactivate", or null.
  const [panel, setPanel] = useState(null);
  const close = () => setPanel(null);
  const hasNotice = notice?.source === userSource(user.id);

  async function save(changes) {
    if (Object.keys(changes).length === 0) return close();
    if (await onUpdate(user, changes)) close();
  }

  return (
    <Fragment>
      <tr className={user.isActive ? undefined : "is-inactive"}>
        <td>
          <div className="cell-primary">
            {user.fullName}
            {isSelf && " (you)"}
          </div>
        </td>
        <td>
          <span className={ROLE_CHIP[user.role] ?? "chip chip--plain"}>{ROLE_LABELS[user.role] ?? user.role}</span>
        </td>
        <td>{user.role === "field_worker" ? (user.areaName ?? "no area") : "—"}</td>
        <td className="nowrap">{user.phone}</td>
        <td>
          <span className={user.isActive ? "chip chip--approved" : "chip"}>{user.isActive ? "Active" : "Inactive"}</span>
        </td>
        <td className="nowrap">{user.lastLoginAt ? shortTime(user.lastLoginAt) : "never"}</td>
        <td className="actions">
          {panel === null && (
            <div className="form-actions">
              <button className="btn btn--sm" onClick={() => setPanel("edit")} disabled={busy}>
                Edit
              </button>
              <button className="btn btn--sm" onClick={() => setPanel("password")} disabled={busy}>
                Reset password
              </button>
              {/* No deactivate on your own row: the server refuses it, and an admin
                  who could press it would be one tap from locking themselves out. */}
              {!isSelf &&
                (user.isActive ? (
                  <button className="btn btn--sm btn--danger" onClick={() => setPanel("deactivate")} disabled={busy}>
                    Deactivate
                  </button>
                ) : (
                  <button className="btn btn--sm" onClick={() => onUpdate(user, { isActive: true })} disabled={busy}>
                    Activate
                  </button>
                ))}
            </div>
          )}
        </td>
      </tr>

      {(panel !== null || hasNotice) && (
        <tr className="row-panel">
          <td colSpan={USER_COLUMNS}>
            <div className="stack">
              {panel === "edit" && (
                <EditUserForm
                  user={user}
                  areas={areas}
                  isSelf={isSelf}
                  busy={busy}
                  onSave={save}
                  onCancel={close}
                />
              )}

              {panel === "password" && (
                <ResetPasswordForm
                  busy={busy}
                  onCancel={close}
                  onReset={async (password) => {
                    if (await onResetPassword(user, password)) close();
                  }}
                />
              )}

              {panel === "deactivate" && (
                // Inline rather than window.confirm(), for RemoveAccountPanel's reasons:
                // a browser dialog cannot say what will happen, and is dismissed by reflex.
                <div className="confirm">
                  <p>
                    Deactivate <strong>{user.fullName}</strong>? They are signed out of the server
                    and cannot sign in online or sync. A phone they already use still opens offline
                    for up to 7 days, but nothing captured on it will reach the server. Their records
                    stay.
                  </p>
                  <div className="form-actions">
                    <button
                      className="btn btn--danger-solid"
                      onClick={async () => {
                        if (await onUpdate(user, { isActive: false })) close();
                      }}
                      disabled={busy}
                    >
                      {busy ? "Saving…" : "Deactivate"}
                    </button>
                    <button className="btn" onClick={close} disabled={busy}>
                      Cancel
                    </button>
                  </div>
                </div>
              )}

              <Notice notice={notice} source={userSource(user.id)} />
            </div>
          </td>
        </tr>
      )}
    </Fragment>
  );
}

function UsersPanel({ users, areas, currentUserId, busy, notice, act }) {
  const onCreate = (user) =>
    act(
      NEW_USER,
      () => createUser(user),
      (created) => `Added ${created.fullName}. They can sign in now.`
    );

  const onUpdate = (user, changes) =>
    act(
      userSource(user.id),
      () => updateUser(user.id, changes),
      (result) => {
        if (changes.isActive === false) {
          return `${user.fullName} is deactivated. ${sessions(result.sessionsRevoked)} signed out.`;
        }
        if (changes.isActive === true) {
          return `${user.fullName} is active again. They sign in with their existing password.`;
        }
        return result.changed.length === 0
          ? "Nothing changed."
          : `Saved ${result.user.fullName}.`;
      }
    );

  const onResetPassword = (user, password) =>
    act(
      userSource(user.id),
      () => resetPassword(user.id, password),
      (result) =>
        result.self
          ? "Your password is changed and every session was signed out, this one included. Sign in again with the new password when asked."
          : `Password changed for ${user.fullName}. ${sessions(result.sessionsRevoked)} signed out.`
    );

  return (
    <>
      <CreateUserForm areas={areas} busy={busy} notice={notice} onCreate={onCreate} />
      <section className="card">
        <div className="card__header">
          <h2 className="card__title">Users</h2>
        </div>
        {users.length === 0 ? (
          <StateMessage title="No users yet." />
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Role</th>
                  <th>Area</th>
                  <th>Phone</th>
                  <th>Status</th>
                  <th>Last sign-in</th>
                  <th>
                    <span className="visually-hidden">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {users.map((user) => (
                  <UserRows
                    key={user.id}
                    user={user}
                    areas={areas}
                    isSelf={user.id === currentUserId}
                    busy={busy}
                    notice={notice}
                    onUpdate={onUpdate}
                    onResetPassword={onResetPassword}
                  />
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}

function sessions(count) {
  return count === 1 ? "1 session" : `${count} sessions`;
}

// ---------------------------------------------------------------------------
// Areas
// ---------------------------------------------------------------------------

// The box an area's offline map pack is cut to. Degrees: copy them from any
// map site's "what's here" (a corner's latitude and longitude). Saving it
// builds nothing: the card then shows the command that does, run on the
// server machine (scripts/build-map-pack.ps1).
function AreaMapBox({ area, busy, onSave, onClose }) {
  const [form, setForm] = useState(() => bboxToForm(area.bbox));
  return (
    <form
      className="stack"
      onSubmit={async (event) => {
        event.preventDefault();
        if (await onSave(area, formToBbox(form))) onClose();
      }}
    >
      <p className="muted">
        The map box: the corners of the area's offline map, in degrees. Keep it to the village or
        ward; a bigger box is a bigger download for every phone in the area. Leave all four empty to
        remove the box.
      </p>
      <div className="form-grid">
        {BBOX_FIELDS.map(({ key, label }) => (
          <label key={key} className="form-field">
            {label}
            <input
              inputMode="decimal"
              value={form[key]}
              onChange={(e) => setForm((current) => ({ ...current, [key]: e.target.value }))}
            />
          </label>
        ))}
      </div>
      <div className="form-actions">
        <button type="submit" className="btn btn--primary" disabled={busy}>
          {busy ? "Saving…" : "Save map box"}
        </button>
        <button type="button" className="btn" onClick={onClose} disabled={busy}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function AreaCard({ area, busy, notice, onRename, onSetBbox }) {
  const [name, setName] = useState(null); // null: not renaming
  const [editingBox, setEditingBox] = useState(false);
  const command = mapPackCommand(area);

  return (
    <li className="card">
      <div className="card__header">
        <div>
          <h3 className="card__title">{area.name}</h3>
          <p className="card__subtitle">
            {area.userCount} active {area.userCount === 1 ? "user" : "users"} ·{" "}
            {area.recordCount} {area.recordCount === 1 ? "household" : "households"}
          </p>
        </div>
        <span className={area.bbox ? "chip chip--approved" : "chip"}>{area.bbox ? "Map box set" : "No map box"}</span>
      </div>

      <div className="card__body">
        {name !== null ? (
          <form
            className="stack"
            onSubmit={async (event) => {
              event.preventDefault();
              if (await onRename(area, name)) setName(null);
            }}
          >
            <label className="form-field">
              New name
              <input value={name} onChange={(e) => setName(e.target.value)} required />
            </label>
            <div className="form-actions">
              <button type="submit" className="btn btn--primary" disabled={busy}>
                {busy ? "Saving…" : "Save"}
              </button>
              <button type="button" className="btn" onClick={() => setName(null)} disabled={busy}>
                Cancel
              </button>
            </div>
          </form>
        ) : editingBox ? (
          <AreaMapBox area={area} busy={busy} onSave={onSetBbox} onClose={() => setEditingBox(false)} />
        ) : command ? (
          <p className="muted">
            Map box: west {area.bbox.west}, south {area.bbox.south}, east {area.bbox.east}, north{" "}
            {area.bbox.north}. To build its offline map, run this on the server machine from the
            Setu folder:
            <br />
            <code>{command}</code>
          </p>
        ) : (
          <p className="muted">No map box: phones show this area's households on a blank grid.</p>
        )}

        <Notice notice={notice} source={areaSource(area.id)} />
      </div>

      {name === null && (
        <div className="card__footer">
          <button className="btn btn--sm" onClick={() => setName(area.name)} disabled={busy}>
            Rename
          </button>
          <button className="btn btn--sm" onClick={() => setEditingBox(true)} disabled={busy || editingBox}>
            {area.bbox ? "Change map box" : "Set map box"}
          </button>
        </div>
      )}
    </li>
  );
}

function AreasPanel({ areas, busy, notice, act }) {
  const [name, setName] = useState("");

  async function handleCreate(event) {
    event.preventDefault();
    const created = await act(
      NEW_AREA,
      () => createArea(name),
      (area) => `Added area ${area.name}.`
    );
    if (created) setName("");
  }

  const onRename = (area, newName) =>
    act(
      areaSource(area.id),
      () => renameArea(area.id, newName),
      (renamed) =>
        // Devices learn the new name from the scope their next sync reports.
        `Renamed to ${renamed.name}. Workers see the new name after their next sync.`
    );

  const onSetBbox = (area, bbox) =>
    act(
      areaSource(area.id),
      () => setAreaBbox(area.id, bbox),
      (saved) =>
        saved.bbox
          ? `Saved the map box of ${saved.name}. Build its map with the command shown, then phones can download it.`
          : `Removed the map box of ${saved.name}.`
    );

  return (
    <>
      <form className="card" onSubmit={handleCreate} aria-labelledby="admin-add-area">
        <div className="card__header">
          <div>
            <h2 className="card__title" id="admin-add-area">
              Add an area
            </h2>
            <p className="card__subtitle">
              Areas cannot be deleted: users and households stay filed under the area they were in.
            </p>
          </div>
        </div>
        <div className="card__body">
          <div className="form-grid">
            <label className="form-field">
              New area (village or ward)
              <input value={name} onChange={(e) => setName(e.target.value)} required />
            </label>
            <div className="form-actions">
              <button type="submit" className="btn btn--primary" disabled={busy}>
                {busy ? "Saving…" : "Add area"}
              </button>
            </div>
          </div>
          <Notice notice={notice} source={NEW_AREA} />
        </div>
      </form>
      {areas.length === 0 ? (
        <section className="card">
          <StateMessage title="No areas yet." />
        </section>
      ) : (
        <ul className="list-reset card-grid">
          {areas.map((area) => (
            <AreaCard
              key={area.id}
              area={area}
              busy={busy}
              notice={notice}
              onRename={onRename}
              onSetBbox={onSetBbox}
            />
          ))}
        </ul>
      )}
    </>
  );
}

// ---------------------------------------------------------------------------
// The screen
// ---------------------------------------------------------------------------

/**
 * Mounted only while the browser reports a connection, so going offline throws
 * every list away with it and coming back starts from a fresh read. Nothing
 * stale is ever drawn under a form that would act on it.
 */
function AdminPanels({ currentUserId, view }) {
  // Users or areas, within the "people" view.
  const [tab, setTab] = useState("users");
  const [data, setData] = useState(null); // { users, areas } | null
  const [loadError, setLoadError] = useState(null);
  const [busy, setBusy] = useState(false);
  // The last change's outcome and where to draw it: { source, tone, text }.
  const [notice, setNotice] = useState(null);
  // Bumped by Refresh and after every change, so the lists always show what the
  // server holds rather than a local guess at the result.
  const [reloadToken, setReloadToken] = useState(0);
  const reload = useCallback(() => setReloadToken((token) => token + 1), []);

  // A message belongs to the view it was made on, as to a tab (switchTab).
  const [shownView, setShownView] = useState(view);
  if (view !== shownView) {
    setShownView(view);
    setNotice(null);
  }

  // State is set only from the promise callbacks, never in the effect body.
  useEffect(() => {
    let cancelled = false;
    Promise.all([listUsers(), listAreas()])
      .then(([usersPage, areasPage]) => {
        if (cancelled) return;
        setData({ users: usersPage.users, areas: areasPage.areas });
        setLoadError(null);
      })
      .catch((error) => {
        if (cancelled) return;
        // Cleared, not kept: lists the server could not confirm are not
        // something to act on.
        setData(null);
        setLoadError(error);
      });
    return () => {
      cancelled = true;
    };
  }, [reloadToken]);

  /**
   * Runs one change and reports it beside `source`, the form or card it came
   * from (see Notice). Resolves to true on success so a form can clear itself,
   * false on failure so it keeps what the admin typed.
   */
  async function act(source, request, successText) {
    setBusy(true);
    setNotice(null);
    try {
      const result = await request();
      setNotice({ source, tone: "ok", text: successText(result) });
      reload();
      return true;
    } catch (error) {
      setNotice({ source, tone: "warn", text: describe(error) });
      return false;
    } finally {
      setBusy(false);
    }
  }

  if (loadError) {
    return (
      <section className="card">
        <StateMessage
          tone="error"
          title="Admin could not be loaded."
          action={
            <button className="btn" onClick={reload}>
              Try again
            </button>
          }
        >
          {loadError instanceof NetworkError ? OFFLINE_MESSAGE : describe(loadError)}
        </StateMessage>
      </section>
    );
  }

  if (!data) {
    return (
      <section className="card">
        <StateMessage tone="loading" title="Loading users and areas…" />
      </section>
    );
  }

  // The forms view reads its own list and has its own Refresh, so a
  // half-built draft is not thrown away by reloading users.
  if (view === "forms") return <FormsPanel />;

  // A message belongs to the tab it was made on. Kept across a switch, it would
  // reappear beside a card the admin is no longer looking at.
  function switchTab(next) {
    setNotice(null);
    setTab(next);
  }

  return (
    <>
      <div className="toolbar">
        <div className="segmented" role="group" aria-label="Users or areas">
          <button
            className="segmented__tab"
            aria-pressed={tab === "users"}
            onClick={() => switchTab("users")}
            disabled={tab === "users"}
          >
            Users ({data.users.length})
          </button>
          <button
            className="segmented__tab"
            aria-pressed={tab === "areas"}
            onClick={() => switchTab("areas")}
            disabled={tab === "areas"}
          >
            Areas ({data.areas.length})
          </button>
        </div>
        <button className="btn" onClick={reload} disabled={busy}>
          <Icon name="refresh" className="btn__icon" />
          Refresh
        </button>
      </div>

      {tab === "users" && (
        <UsersPanel
          users={data.users}
          areas={data.areas}
          currentUserId={currentUserId}
          busy={busy}
          notice={notice}
          act={act}
        />
      )}
      {tab === "areas" && <AreasPanel areas={data.areas} busy={busy} notice={notice} act={act} />}
    </>
  );
}

/**
 * @param {object} props
 * @param {string} props.currentUserId
 * @param {boolean} props.online
 * @param {"people"|"forms"} [props.view]  which part of admin the sidebar opened
 */
export default function AdminScreen({ currentUserId, online, view = "people" }) {
  const header = VIEW_HEADER[view];
  return (
    <div className="page">
      {/* Said up front, as the conflict screen does: this is one of the places
          in the app that do not work offline. */}
      <PageHeader title={header.title} description={header.description} onlineOnly />
      {/* navigator.onLine is trusted only in this direction. "Offline" means no
          network interface at all, so there is no point drawing forms. "Online"
          proves nothing, which is why AdminPanels also shows the offline message
          when a request cannot reach the server. */}
      {online ? (
        <AdminPanels currentUserId={currentUserId} view={view} />
      ) : (
        <StateMessage tone="offline" title={OFFLINE_MESSAGE} />
      )}
    </div>
  );
}
