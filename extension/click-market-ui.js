// The venue supplies the ticker. The worker binds the verified spot bar to
// this document before the news and historical CoinGecko lookup starts.
(() => {
  const { tr } = globalThis.PerpAtlasI18n;
  function create({ note, button, send, venue, settings }) {
    return async function marketDetails(block, pick, valid) {
      if (!valid()) return;
      block.replaceChildren(note(tr('市況を取得中…', 'Loading market data…')));
      const refresh = () => marketDetails(block, pick, valid);
      const reply = await send('live-click-market', { symbol:pick.symbol, brief:true }).catch(() => null);
      if (!valid()) return;
      const overview = reply?.overview;
      if (!overview?.fundamentalsToken) {
        block.replaceChildren(note(tr('銘柄と時刻を確認できませんでした。', 'Could not verify the market and time.')),
          button(tr('再取得', 'Refresh'), refresh));
        return;
      }
      const { end, fundamentalsToken:token } = overview;
      block.replaceChildren();
      globalThis.PerpAtlasFundamentals.mount(block, { panel:true, auto:true, valid, refresh, settings,
        fallback:overview, context:{kind:'overview', asset:pick.symbol, venue, start:end - 300_000, end,
          time:overview.asOf ?? end, minutes:5, token} });
    };
  }
  globalThis.PerpAtlasMarket = Object.freeze({ create });
})();
