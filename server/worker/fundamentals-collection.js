import { DurableObject } from 'cloudflare:workers';
import { createFundamentalsCollection } from '../fundamentals-collection.js';

// No public fetch route. Only the cron handler and authenticated gate call it.
export class FundamentalsCollection extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.collection = createFundamentalsCollection({
      env, scope: 'invite', sql: ctx.storage.sql,
      transaction: action => ctx.storage.transactionSync(action),
    });
  }

  poll() { return this.collection.poll(); }

  search(input) { return this.collection.search(input); }
}
