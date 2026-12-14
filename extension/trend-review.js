// Shared by the background worker and the model gateway. The market lookup
// points are private to the extension, never part of a model request.
import './trade-trends.js';
import { validTrendContext } from './trend-context.js';
import { validSummary, reviewTextLimit } from './fundamentals.js';

export const trendSections = Object.freeze(['summary', 'strengths', 'weaknesses', 'next']);
const exact = (value, names) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));

export function validTrendInput(input) {
  const context = Object.hasOwn(input ?? {}, 'marketContext');
  return !!exact(input, ['version','locale','stats', ...(context ? ['marketContext'] : [])]) &&
    input.version === 1 && ['ja','en'].includes(input.locale) &&
    globalThis.PerpAtlasTradeTrends.validStats(input.stats) && input.stats.total.count >= 2 &&
    (!context || validTrendContext(input.marketContext, input.stats));
}

export function validTrendOutput(input, result) {
  if (!exact(result, trendSections)) return false;
  // Known comparison intervals can be named even when their number isn't
  // present as a count. Prices, rates and exact timestamps remain excluded.
  const counts = new Set();
  function collect(value) {
    if (Number.isInteger(value)) counts.add(String(value));
    else if (value && typeof value === 'object') Object.values(value).forEach(collect);
  }
  collect(input.stats);
  collect(input.marketContext);
  const texts = Object.values(result);
  return texts.every(text => {
    if (typeof text !== 'string' || [...text].length > reviewTextLimit) return false;
    const normalized = text.normalize('NFKC');
    if (/[\p{Sc}%]|\d[.,:]\d|\d\s*(?:円|ドル|percent\b)/iu.test(normalized)) return false;
    const prose = normalized.replace(/\d+(?:[ -]?(?:分|時間|min(?:ute)?s?\b|h(?:ou)?rs?\b))?/gi, match => {
      if (/^\d+$/.test(match)) return counts.has(match) ? '#' : match;
      const minutes = /分|min/i.test(match);
      const number = parseInt(match, 10);
      const allowed = minutes ? number === 5 || (number === 15 && input.stats.source === 'import') :
        (number === 1 && (input.stats.source === 'import' || input.marketContext)) ||
        (number === 24 && input.marketContext);
      return allowed ? '#' : match;
    });
    return validSummary(prose, input.locale, reviewTextLimit, true);
  }) && new Set(texts.map(text => text.trim())).size === texts.length;
}
