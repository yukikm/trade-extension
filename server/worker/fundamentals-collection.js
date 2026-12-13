import { DurableObject } from 'cloudflare:workers';
import { createFundamentalsCollection } from '../fundamentals-collection.js';
import { ApiError } from '../market-data.js';
import { publicFeed, publicFundamentalsEnv } from './public-fundamentals.js';

// No public fetch route. Only an authenticated gate starts a search.
export class FundamentalsCollection extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.controllers = new Map();
    this.cancelled = new Map();
    const isPublic = ctx.id.toString() === env.FUNDAMENTALS.idFromName(publicFeed).toString();
    this.collection = createFundamentalsCollection({
      env: isPublic ? publicFundamentalsEnv(env) : env, scope: isPublic ? 'public' : 'invite', sql: ctx.storage.sql,
      transaction: action => ctx.storage.transactionSync(action),
    });
  }

  async search(input, operationId) {
    if (typeof operationId !== 'string' || !/^[a-f0-9-]{36}$/.test(operationId) || this.controllers.has(operationId))
      throw Error('Invalid search operation');
    const controller = new AbortController();
    this.pruneCancellations();
    if (this.cancelled.delete(operationId)) controller.abort();
    this.controllers.set(operationId, controller);
    try { return { snapshot: await this.collection.search(input, controller.signal) }; }
    catch (error) {
      // Custom Error properties are not preserved across Durable Object RPC.
      return { error: error instanceof ApiError ? { status: error.status, code: error.code } :
        ['AbortError', 'TimeoutError'].includes(error?.name) ? { status: 504, code: 'source_timeout' } :
          { status: 503, code: 'source_unavailable' } };
    }
    finally { this.controllers.delete(operationId); }
  }

  pruneCancellations() {
    for (const [id, until] of this.cancelled) if (until <= Date.now()) this.cancelled.delete(id);
  }

  cancel(operationId) {
    this.pruneCancellations();
    const controller = this.controllers.get(operationId);
    if (controller) controller.abort();
    else {
      // Preserve a cancellation delivered before its search RPC. These opaque
      // operation IDs expire in memory and never contain query/article data.
      if (this.cancelled.size >= 1024) this.cancelled.delete(this.cancelled.keys().next().value);
      this.cancelled.set(operationId, Date.now() + 20_000);
    }
  }
}
