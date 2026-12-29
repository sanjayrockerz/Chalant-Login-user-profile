// Use Auth-owned identifiers even during recovery when Profile is unavailable.
// An optional registration hint is never stored or fetched from Profile.
export function accountInputs(email: string, hint?: string): string[] {
  const local = email.split("@")[0];
  return [...new Set([email, local, local.split("+")[0], hint?.trim()].filter(
    (value): value is string => !!value,
  ))];
}
