/** A problem the user can act on. Its message is safe to display. */
export class UserError extends Error {
  override readonly name = 'UserError';
}
