// An HTTP range can itself be valid JSON (including an empty page).
// Never use a partial page to establish a terminal cursor or a filled order.
export function partialResponse(response) {
  return response.status === 206 || response.headers?.has('content-range') === true;
}

export function rpcResult(body, id) {
  return body?.jsonrpc === '2.0' && body.id === id && !Object.hasOwn(body,'error') && Object.hasOwn(body,'result');
}

export function completePage(page) {
  return page && [page.hasMore, page.has_more].every(v => v == null || v === false) &&
    page.nextCursor == null && page.next_cursor == null && (page.coverage == null || page.coverage === 'complete');
}
