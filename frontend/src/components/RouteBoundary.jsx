import { Component } from "react";
import { Link } from "react-router-dom";
import { isChunkLoadError } from "../lib/productionPresentation.js";

/** Keep a failing route from unmounting surrounding navigation. No automatic reload:
 * background prefetch failures must never discard unsaved employee input. */
export default class RouteBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error, info) {
    console.error("[route] render failed:", error, info?.componentStack);
  }

  componentDidUpdate(prevProps) {
    // Clear the error when the user navigates away from the broken screen.
    if (this.state.error && prevProps.pathname !== this.props.pathname) {
      this.setState({ error: null });
    }
  }

  render() {
    if (!this.state.error) return this.props.children;
    const chunk = isChunkLoadError(this.state.error);
    return (
      <section className="mx-auto w-full max-w-[720px] p-8" role="alert">
        <h1 className="text-lg font-semibold">{chunk ? "This page needs a fresh connection" : "This screen could not be opened"}</h1>
        <p className="mt-2 text-sm text-muted">
          {chunk ? "The ERP may have just been updated, or a page file could not be downloaded. Check your internet connection and reload this page." : "An unexpected screen error occurred. Reload this page or open another workspace screen. If it repeats, contact your ERP administrator."}
        </p>
        <p className="mt-2 text-sm text-muted">Reloading may discard unsaved changes. It does not change saved ERP records.</p>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 16 }}>
          <button type="button" className="btn btn--primary" onClick={() => window.location.reload()}>Reload page</button>
          {this.props.contained && !chunk ? <Link className="btn" to={this.props.home || "/"}>Return to workspace</Link> : <a className="btn" href={this.props.home || "/"}>Return to workspace</a>}
        </div>
      </section>
    );
  }
}

