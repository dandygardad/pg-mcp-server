/** An expected refusal. The server returns it to the client as { success: false, error, message }. */
export class ToolError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
