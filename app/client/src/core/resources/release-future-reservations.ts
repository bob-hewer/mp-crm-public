import { shallowRef, type InjectionKey } from 'vue';
import { ApiError, CommandCancelledError } from '@core/http/errors';

export class ReservationRelease {
  readonly current = shallowRef<{ resolve: (accept: boolean) => void }>();
  private readonly pending: { resolve: (accept: boolean) => void }[] = [];
  async execute<T>(operation: (release: boolean) => Promise<T>): Promise<T> {
    try {
      return await operation(false);
    } catch (error) {
      if (!(error instanceof ApiError) || error.code !== 'FUTURE_RESERVATIONS') throw error;
      const accepted = await new Promise<boolean>((resolve) => {
        const request = {
          resolve: (answer: boolean) => {
            if (request !== this.current.value) return;
            this.current.value = this.pending.shift();
            resolve(answer);
          },
        };
        if (this.current.value) this.pending.push(request);
        else this.current.value = request;
      });
      if (!accepted) throw new CommandCancelledError();
      return operation(true);
    }
  }
  cancelAll() {
    while (this.current.value) this.current.value.resolve(false);
  }
}
export const reservationReleasePort = Symbol(
  'Future reservation release',
) as InjectionKey<ReservationRelease>;
