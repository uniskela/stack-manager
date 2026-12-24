/** Never requested; it only gives relative values an origin to resolve against. */
const BASE = 'http://app.invalid';

/**
 * Where to go after sign-in, limited to paths inside this app. The value comes from the address bar, and
 * browsers drop tabs and newlines and read "\" as "/", so a prefix check on the raw text can be fooled.
 * This resolves the value as a browser would and returns that result, so what was checked is what is used.
 */
export function safeNextPath(value: string | string[] | undefined): string {
  const raw = Array.isArray(value) ? value[0] : value;
  if (!raw?.startsWith('/') || !URL.canParse(raw, BASE)) return '/';
  const url = new URL(raw, BASE);
  const path = url.pathname + url.search + url.hash;
  // Resolving "/.//host" leaves "//host", which would name another site when used again.
  return url.origin === BASE && !path.startsWith('//') ? path : '/';
}
