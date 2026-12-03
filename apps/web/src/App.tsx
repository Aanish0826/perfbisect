import { useState } from "react";
import { BrowserRouter, NavLink, Route, Routes } from "react-router-dom";
import { EvaluationPage } from "./pages/EvaluationPage.js";
import { HistoryPage } from "./pages/HistoryPage.js";
import { OverviewPage } from "./pages/OverviewPage.js";
import { PrDetailPage } from "./pages/PrDetailPage.js";

export function DashboardRoutes({
  adminToken,
  onSaveToken,
  onClearToken,
}: {
  adminToken: string;
  onSaveToken: (token: string) => void;
  onClearToken: () => void;
}) {
  const [draftToken, setDraftToken] = useState(adminToken);

  return (
    <div className="app-shell">
      <a className="skip-link" href="#main-content">
        Skip to main content
      </a>

      <header className="site-header">
        <div className="site-header-inner">
          <div style={{ display: "flex", alignItems: "center", gap: "1rem", flexWrap: "wrap" }}>
            <NavLink className="brand" to="/">
              <span aria-hidden="true">◆</span>
              <span>PerfBisect</span>
            </NavLink>

            <nav className="nav-links" aria-label="Primary navigation">
              <NavLink className="nav-link" to="/" end>
                Overview
              </NavLink>
              <NavLink className="nav-link" to="/evaluation">
                Evaluation
              </NavLink>
            </nav>
          </div>

          <form
            className="auth-controls"
            onSubmit={(e) => {
              e.preventDefault();
              onSaveToken(draftToken.trim());
            }}
          >
            <label htmlFor="admin-token-input" className="muted" style={{ fontSize: "0.82rem" }}>
              Admin token
            </label>
            <input
              id="admin-token-input"
              type="password"
              className="token-input"
              placeholder="Optional Bearer token"
              value={draftToken}
              onChange={(e) => {
                setDraftToken(e.target.value);
              }}
            />
            <button type="submit" className="btn btn-primary">
              Apply
            </button>
            {adminToken.length > 0 && (
              <button
                type="button"
                className="btn"
                onClick={() => {
                  setDraftToken("");
                  onClearToken();
                }}
              >
                Clear
              </button>
            )}
          </form>
        </div>
      </header>

      <main id="main-content" className="main-content">
        <Routes>
          <Route path="/" element={<OverviewPage adminToken={adminToken} />} />
          <Route path="/repos/:owner/:name" element={<OverviewPage adminToken={adminToken} />} />
          <Route
            path="/repos/:owner/:name/pulls/:number"
            element={<PrDetailPage adminToken={adminToken} />}
          />
          <Route
            path="/repos/:owner/:name/history"
            element={<HistoryPage adminToken={adminToken} />}
          />
          <Route path="/evaluation" element={<EvaluationPage adminToken={adminToken} />} />
        </Routes>
      </main>
    </div>
  );
}

const SESSION_TOKEN_KEY = "perfbisect_admin_token";

export function App() {
  const [adminToken, setAdminToken] = useState<string>(() => {
    try {
      return sessionStorage.getItem(SESSION_TOKEN_KEY) ?? "";
    } catch {
      return "";
    }
  });

  const handleSaveToken = (next: string) => {
    setAdminToken(next);
    try {
      if (next.length > 0) {
        sessionStorage.setItem(SESSION_TOKEN_KEY, next);
      } else {
        sessionStorage.removeItem(SESSION_TOKEN_KEY);
      }
    } catch {
      // Ignore sessionStorage unavailable
    }
  };

  return (
    <BrowserRouter>
      <DashboardRoutes
        adminToken={adminToken}
        onSaveToken={handleSaveToken}
        onClearToken={() => {
          handleSaveToken("");
        }}
      />
    </BrowserRouter>
  );
}
