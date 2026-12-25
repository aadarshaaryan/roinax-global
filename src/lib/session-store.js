import { PrismaSessionStore } from '@quixo3/prisma-session-store';

/**
 * Wraps PrismaSessionStore in application code to:
 * 1. Catch initial $connect() failures so startup never crashes with an unhandled rejection.
 * 2. Clear checkInterval in stopInterval() so pruning resumes automatically after temporary DB outages.
 * 3. Log background prune() failures instead of swallowing them silently.
 */
export class ResilientPrismaSessionStore extends PrismaSessionStore {
  async connect() {
    try {
      await this.prisma?.$connect?.();
    } catch (err) {
      console.error(
        '[SESSION_STORE] Initial database connection failed; will retry on requests:',
        err?.code || err?.message || err
      );
    }
    return this.validateConnection();
  }

  startInterval(onIntervalError) {
    const errorHandler =
      typeof onIntervalError === 'function'
        ? onIntervalError
        : (err) => {
            console.error(
              '[SESSION_STORE] Background session prune error:',
              err?.code || err?.message || err
            );
          };

    super.startInterval(errorHandler);
    if (this.checkInterval && typeof this.checkInterval.unref === 'function') {
      this.checkInterval.unref();
    }
  }

  stopInterval() {
    super.stopInterval();
    // Base store clears the timer without nulling checkInterval, which blocks startInterval() on DB recovery.
    this.checkInterval = null;
  }
}
