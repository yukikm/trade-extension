// Synthetic fixtures for the exchange order-panel browser checks.
module.exports = {
  phoenix: ['https://www.phoenix.trade/SOL', `
    <div data-testid="market-selector-controls"><button role="combobox">SOL 25x</button></div>
    <section role="tabpanel" id="desktop-content-orderEntry" data-state="active">
      <button id="margin">Cross</button>
      <div role="tablist"><button role="tab" aria-selected="true">Market</button>
        <button role="tab" aria-selected="false">Limit</button></div>
      <div role="radiogroup"><button role="radio" aria-checked="true">Long/Buy</button>
        <button role="radio" aria-checked="false">Short/Sell</button></div>
      <div data-disabled="false" data-state="default">
        <div><label for="order-size-input"><span>Order Size</span></label>
          <div data-input-frame-action="true"><button>SOL</button></div></div>
        <div data-input-frame-control="true"><span><input id="order-size-input" inputmode="decimal" value="1.5"></span></div>
      </div>
      <button role="checkbox" id="reduce" aria-checked="false">Reduce Only</button>
      <button role="checkbox" aria-checked="false">Take Profit / Stop Loss</button>
      <button id="entry">Place Order</button>
    </section>`],
  gmtrade: ['https://gmtrade.xyz/trade/SOL-USD', `
    <div class="trade-header"><div class="market-selector"><div class="token-info">
      <span class="token-symbol">SOL/USD[USDC-USDC]</span></div></div></div>
    <div class="tradeBox-exchangeForm">
      <div class="tradeBox-exchangeForm-marketTypeCom"><div class="tabs"><button class="tab tabSelected">Long</button></div>
        <div class="trade-type-tabs"><button class="trade-type-tab-selected">Market</button></div></div>
      <div class="tradeBox-exchangeForm-sizeInputCom"><div class="box"><label>Size</label><div class="item">
        <div class="item-input"><input inputmode="decimal" value="1.5"><div class="item-select--sizeUnit"><span>SOL</span></div></div>
      </div></div></div>
      <div class="tradeBox-exchangeForm-profitLossGtCom"><div class="profitLoss">
        <span class="profitLoss-label">Take Profit / Stop Loss</span>
        <div class="toggle-switch-wrapper"><div class="toggle-switch"><button class="toggle-switch-handle">Off</button></div></div>
      </div></div>
      <div class="tradeBox-exchangeForm-buttonDiv"><button type="submit" data-qa="confirm-trade-button" id="entry">Long SOL</button></div>
    </div>`],
};
