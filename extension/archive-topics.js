// Labels describe subjects, not verified outcomes. Only literals from this
// module may cross the model boundary, never a match or a headline fragment.
const themes = [
  [/\b(?:network|protocol|mainnet|blockchain) upgrades?\b|\bhard fork\b/, 'network upgrade'],
  [/\b(?:network|chain|mainnet) (?:outage|halt|disruption|downtime|congestion)\b/, 'network disruption'],
  [/\b(?:governance|validator vote|community vote)\b/, 'protocol governance'],
  [/\b(?:mainnet launch|testnet|software release|protocol update)\b/, 'protocol development'],
  [/\b(?:on chain activity|transaction (?:fees?|count|volume)|active addresses|network usage)\b/, 'network activity'],
  [/\b(?:privacy coins?|shielded transactions?|zero knowledge proofs?)\b/, 'transaction privacy'],
  [/\b(?:halving|token unlocks?|token burns?|issuance|circulating supply)\b/, 'token supply'],
  [/\b(?:staking|validator rewards?)\b/, 'staking and validation'],
  [/\b(?:hacks?|hacked|exploits?|exploited|breach|vulnerabilit(?:y|ies)|phishing)\b/, 'security risk'],
  [/\b(?:regulat(?:ion|ions|ory|ors?)|legislation|sec|cftc|enforcement action|sanctions?)\b/, 'regulation'],
  [/\b(?:lawsuits?|court ruling|litigation|sues|sued|indictment)\b/, 'legal proceedings'],
  [/\b(?:adoption|payments?|merchant acceptance)\b/, 'adoption and payments'],
  [/\b(?:partnerships?|integrat(?:es?|ed|ion|ions)|partners with)\b/, 'partnerships and integration'],
  [/\b(?:delist(?:s|ed|ing)?|exchange listings?|listed on)\b/, 'exchange listing status'],
  [/\b(?:etfs?|exchange traded funds?)\b/, 'exchange traded funds'],
  [/\b(?:inflows?|outflows?|fund flows?)\b/, 'capital flows'],
  [/\b(?:corporate holdings|treasur(?:y|ies)|strategic reserve|institutional demand)\b/, 'institutional holdings and demand'],
  [/\b(?:exchange (?:reserves|balances|deposits|withdrawals)|transfers? to (?:an )?exchange)\b/, 'exchange transfers and balances'],
  [/\b(?:decentralized finance|defi|total value locked|tvl)\b/, 'decentralized finance'],
  [/\b(?:federal reserve|fed|fomc|interest rates?|rate (?:cuts?|hikes?))\b/, 'monetary policy'],
  [/\b(?:inflation|consumer prices?|cpi)\b/, 'inflation'],
  [/\b(?:liquidations?|liquidated)\b/, 'liquidations'],
  [/\b(?:open interest|funding rates?|futures|perpetuals?)\b/, 'derivatives market'],
  [/\b(?:trading volume|market liquidity)\b/, 'trading activity'],
  [/\b(?:support|resistance) (?:levels?|zone|line)|\b(?:key|price) (?:support|resistance)\b/, 'technical support or resistance'],
  [/\b(?:bearish|bullish) (?:divergence|crossover|signal|pattern)|\b(?:rsi|moving average|macd)\b/, 'technical indicator'],
  [/\b(?:market sentiment|fear and greed|investor sentiment)\b/, 'market sentiment'],
];

export function archiveTopics(title) {
  if (typeof title !== 'string' || title.length > 320) return [];
  const text = title.toLowerCase().replace(/[-–—\s]+/g, ' ');
  const topics = [];
  const target = /\b(?:price targets?|bullish target|upside target)\b|\b(?:targets?|eyes?) \$|\$[\d,.]+[km]? (?:price )?target\b/.test(text);
  if (target) {
    const upside = /\b(?:bullish|upside|higher target|targets? a higher)\b/.test(text);
    topics.push(upside ? 'speculative upside target' : 'price target speculation');
  }
  if (/\b(?:mining|miners?|hashrate|hash rate)\b/.test(text)) {
    const revenue = /\b(?:revenue|income|earnings?|earns?|earned|rewards?)\b/.test(text);
    const power = /\b(?:per (?:mega)?watt|per mw|unit of power)\b/.test(text);
    topics.push(revenue && power ? 'mining revenue per unit of power' : revenue ? 'mining revenue' : 'mining');
    if (/\b(?:vs|versus|than|compared|comparison|beats?|outpaces?|overtakes?|surpasses?|outperforms?|exceeds?|tops?)\b/.test(text))
      topics.push('mining comparison');
  }
  if (/\bprice holds? above\b/.test(text)) topics.push('price holding above a level');
  if (/\bsell signal\b/.test(text)) topics.push('technical sell signal');
  if (/\bpennant\b/.test(text)) topics.push('pennant chart pattern');
  if (/\b(?:breakout|breaks? out)\b/.test(text)) topics.push('technical breakout');
  if (/\brall(?:y|ies|ied)\b/.test(text)) topics.push('price rally');
  else if (/\bprice (?:drops?|falls?|slumps?|plunges?|declines?)\b/.test(text)) topics.push('price decline');
  else if (/\bprice (?:rises?|climbs?|gains?|surges?|jumps?)\b/.test(text)) topics.push('price increase');
  if (/\b(?:criticism|backlash|critics|criticized|criticised)\b/.test(text)) topics.push('public criticism');
  if (/\bwhales?\b/.test(text)) topics.push('large holder activity');
  if (/\bshort(?:s| positions?)? (?:down|underwater|losses|loses?|lost)\b/.test(text))
    topics.push('short position losses');
  else if (/\bshort (?:positions?|sellers?|squeeze)\b/.test(text)) topics.push('short positioning');
  for (const [pattern, label] of themes) if (pattern.test(text)) topics.push(label);
  // A speculative cue alone cannot supply a subject or establish an event.
  const outlook = /\b(?:could|might|will|predicts?|predictions?|forecasts?|outlook|speculation|rumou?rs?)\b|\?/.test(text);
  if (!target && outlook && /\bprice\b/.test(text) && !topics.length) topics.push('price outlook');
  if (!topics.length && /\b(?:price|market cap|volatility|all time high|all time low)\b/.test(text))
    topics.push('market price and valuation');
  if (!target && outlook && topics.length) topics.unshift('forecast or speculation');
  if (topics.length && /\b(?:denies|denied|rejects?|rejected|no|not|false|debunks?|disputes?)\b/.test(text))
    topics.unshift('negation or disputed claim');
  else if (topics.length && /\b(?:planned|proposed|proposals?|plans to|pending|delayed|postponed)\b/.test(text))
    topics.unshift('pending or proposed development');
  return topics.slice(0, 4);
}
