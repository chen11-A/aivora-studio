/** An HTTP endpoint explicitly rejected the requested operation before accepting a task. */
export class RemoteRequestRejectedError extends Error {
  constructor(message: string) { super(message); this.name = "RemoteRequestRejectedError"; }
}
