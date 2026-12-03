export interface ErrorPresentation {
  httpStatus?: number;
  humanCode: string;
  title: string;
  description: string;
  severity: 'warning' | 'error';
}

export class ApiError extends Error {
  public readonly occurredAt = new Date().toISOString();
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly correlationId?: string,
    public readonly details?: Record<string, unknown>,
    public readonly presentation?: ErrorPresentation,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}
export class ContractError extends Error {
  constructor(
    public readonly endpoint: string,
    public readonly status?: number,
  ) {
    super(`Response contract is invalid: ${endpoint}`);
    this.name = 'ContractError';
  }
}

/** Explicit cancellation of an uncommitted command, distinct from a transport abort. */
export class CommandCancelledError extends DOMException {
  constructor() {
    super('Command cancelled', 'AbortError');
  }
}
export function isAbort(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError';
}

/** Cached data must not survive an access, request-contract or missing-resource error. */
export function blocksCachedData(error: unknown): boolean {
  return (
    error instanceof ContractError ||
    (error instanceof ApiError && error.status >= 400 && error.status < 500)
  );
}
