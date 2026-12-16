/* A refusal with the same code the old database gave, so the app's error handling keeps working. */
export class DbError extends Error { constructor(message, code = "42501", status = 400) { super(message); this.code = code; this.status = status; } }
