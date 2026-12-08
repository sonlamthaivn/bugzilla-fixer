// An error with the HTTP status the API should answer with; the message is shown to the user.
export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
