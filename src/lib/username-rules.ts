import { z } from "zod";

// Mirrors `MAX_USERNAME_LENGTH` and `_printable_name` in the backend's `app/schemas/user.py`.
export const MAX_USERNAME_LENGTH = 64;

// The name is the greeting in every email and the display name on its `To` line, so a line break in
// it lays out text of the writer's choosing in mail the product sends. Format characters (Cf) stay
// allowed, as in the backend: emoji sequences and some scripts need zero-width joiners.
export const usernameSchema = z
  .string()
  .trim()
  .min(1, "Username is required")
  .max(MAX_USERNAME_LENGTH, `Use a name of at most ${MAX_USERNAME_LENGTH} characters`)
  .regex(/^[^\p{Cc}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}]*$/u, "Use a name without line breaks or control characters");

/** Why a username would be refused by the backend, or null when it would not. */
export function usernameProblem(username: string): string | null {
  const result = usernameSchema.safeParse(username);
  return result.success ? null : (result.error.issues[0]?.message ?? "Invalid username");
}
