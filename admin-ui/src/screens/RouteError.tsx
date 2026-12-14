import { isRouteErrorResponse, Link, useRouteError } from "react-router";

// Shows neither the error message nor the stack trace. Without an error
// boundary React Router would show both, styled with React style props.
export function RouteError() {
  const error = useRouteError();
  return (
    <main className="content">
      <h1>Something went wrong</h1>
      {isRouteErrorResponse(error) && (
        <p>
          {error.status} {error.statusText}
        </p>
      )}
      <p>
        <Link to="/">Go to Artifacts</Link>
      </p>
    </main>
  );
}
