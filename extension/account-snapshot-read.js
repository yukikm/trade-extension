import { request } from './account.js';
import { decimal, numeric } from './decimal.js';

export function check(condition, reason = 'invalid_account_snapshot') {
  if (!condition) throw Error(reason);
}

export function amount(value) {
  check(numeric(value));
  const result = decimal(value, { exact: true });
  check(result !== null);
  return result;
}

export function completePage(page) {
  return page && [page.hasMore, page.has_more].every(v => v == null || v === false) &&
    page.nextCursor == null && page.next_cursor == null && (page.coverage == null || page.coverage === 'complete');
}

export function readJson(fetcher, url, options, exactFields) {
  return request(async (url, init) => {
    const response = await fetcher(url, init);
    check(response.status !== 206 && !response.headers?.has('content-range'), 'incomplete_response');
    return response;
  }, url, options, undefined, exactFields);
}

export function snapshotFailure(source, error, signal) {
  signal?.throwIfAborted();
  return { positions: [], orders: [], mode: 'net', complete: false, reason: error.message, source };
}
