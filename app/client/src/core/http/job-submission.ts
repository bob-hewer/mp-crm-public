/** Preserve the idempotency key for an identical retry, not for a changed command. */
export class JobSubmission {
  private signature = '';
  private key = '';
  prepare<T extends object>(command: T): T & { idempotencyKey: string } {
    const signature = JSON.stringify(command);
    if (signature !== this.signature) {
      this.signature = signature;
      this.key = crypto.randomUUID();
    }
    return { ...command, idempotencyKey: this.key };
  }
}
