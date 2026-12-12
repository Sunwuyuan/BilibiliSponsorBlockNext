// The origin is selected by the deployment. Relative API routes work behind a shared gateway.
export const apiOrigin = new URL(import.meta.env.VITE_API_ORIGIN || location.origin).origin;
export const apiUrl = (path) => new URL(path, apiOrigin).href;
