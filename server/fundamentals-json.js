import { parseUniqueJson } from './explanation-model.js';

export async function readPage(response, limit = 1_048_576) {
  if (response.status !== 200 || response.headers.has('content-range')) throw Error();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let data = '', size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > limit) throw Error();
    data += decoder.decode(chunk, { stream: true });
  }
  return parseUniqueJson(data + decoder.decode());
}
