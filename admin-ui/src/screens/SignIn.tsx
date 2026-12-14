import { Link, useLocation } from "react-router";

// Sign in is outside the common layout, so it has its own <main>.
export function SignIn() {
  const location = useLocation();
  return (
    <main className="content">
      <h1>Sign in</h1>
      <div className="sign-in-options">
        <button
          type="button"
          className="button button-primary"
          aria-disabled="true"
        >
          Sign in with a passkey
        </button>
        <p>
          {/* Points to this screen with its query, so the return target is
              kept, until signing in with Google has a URL to start at. */}
          <Link to={{ search: location.search }} aria-disabled="true">
            Sign in with Google
          </Link>{" "}
          <span className="muted">(first-time setup and recovery)</span>
        </p>
      </div>
    </main>
  );
}
