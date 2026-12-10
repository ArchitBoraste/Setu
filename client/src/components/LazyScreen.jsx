import { Component, Suspense } from "react";

// The frame around a screen loaded with React.lazy (every screen drawn only for
// supervisors or admins, see App.jsx): its heading while the chunk downloads,
// and a way out if it cannot.
//
// A lazy screen is not in the precache, so the first time it is drawn after an
// install or an update it has to come from the server; after that the service
// worker answers from its own cache, offline too (vite.config.js). Loading can
// therefore fail only with no connection on that first draw, or on a shell
// still running the build before a deploy, whose chunk name the server no
// longer has. React.lazy keeps the failure for the life of the page, so the
// way out is a reload, as for the dashboard's charts.

const styles = {
  section: { marginTop: "2rem", borderTop: "1px solid #ddd", paddingTop: "1rem" },
  muted: { color: "#666", fontSize: 14 },
  notice: {
    padding: "0.5rem 0.75rem",
    borderRadius: 4,
    fontSize: 14,
    border: "1px solid #b45309",
    background: "#fffbeb",
    color: "#111",
  },
};

class LoadBoundary extends Component {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error) {
    console.error(`${this.props.title} could not be loaded:`, error);
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div style={styles.section}>
        <h2>{this.props.title}</h2>
        <p role="alert" style={styles.notice}>
          This screen could not be loaded. It downloads the first time it opens after Setu is
          installed or updated, so it needs a connection then. Check the connection, then{" "}
          <button onClick={() => window.location.reload()}>Reload</button>. If Setu has just been
          updated, reload from the update prompt.
        </p>
      </div>
    );
  }
}

/** Draws `children` (a React.lazy screen) under `title` while it loads, and if it fails to. */
export default function LazyScreen({ title, children }) {
  return (
    <LoadBoundary title={title}>
      <Suspense
        fallback={
          <div style={styles.section}>
            <h2>{title}</h2>
            <p style={styles.muted}>Loading…</p>
          </div>
        }
      >
        {children}
      </Suspense>
    </LoadBoundary>
  );
}
