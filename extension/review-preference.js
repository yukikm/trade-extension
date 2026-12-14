// One device-wide preference for automatic market, candle and trade reviews.
// This setting never enables pairing, AI comparisons or other assistance.
export const reviewPreference = 'perp-atlas/automatic-reviews';

export async function automaticReviews(api) {
  const saved = (await api.storage.local.get(reviewPreference))[reviewPreference];
  return saved === undefined || saved === true;
}
