import { NavLink, Outlet } from "react-router";

export function Layout() {
  return (
    <>
      <header className="site-header">
        <nav aria-label="Main" className="site-nav">
          <NavLink to="/" end>
            Artifacts
          </NavLink>
          <NavLink to="/settings/passkeys">Passkeys</NavLink>
        </nav>
        <button type="button" className="button">
          Sign out
        </button>
      </header>
      <main className="content">
        <Outlet />
      </main>
    </>
  );
}
