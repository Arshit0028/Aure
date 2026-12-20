import assert from 'node:assert/strict';

// Only touch an unsaved draft in the disposable browser session. 640 CSS px
// exercises the effective layout width of a 1280 px window at 200% zoom.
export async function comparisonScale(page, editor) {
  const size = page.viewportSize();
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const settings = editor.getByText('Suppliers and terms', { exact: false });
  await settings.click();
  const add = editor.getByRole('button', { name: 'Add supplier' });
  await add.click();
  await add.click();
  await settings.click();
  await editor.getByRole('button', { name: 'Add a line' }).evaluate(button => {
    for (let i = 2; i < 88; i++) button.click();
  });
  const lines = editor.locator('.ce-line');
  await lines.nth(87).waitFor({ state: 'attached' });
  assert.equal(await lines.count(), 88);
  const rate = lines.last().locator('.ce-bid').last().getByLabel(/rate, line 88/);
  await rate.fill('12345');
  for (const width of [1440, 1280, 640]) {
    await page.setViewportSize({ width, height: 900 });
    await rate.press('End');
    await rate.press('6');
    assert.ok(await rate.evaluate(input => input === document.activeElement), 'Lost rate focus at ' + width);
    const overflow = await lines.evaluateAll(nodes => nodes.findIndex(row => {
      const bids = [...row.querySelectorAll('.ce-bid')];
      return bids.length !== 3 || row.scrollWidth > row.clientWidth + 1 || bids.some(bid => {
        const [model, price, amount] = [...bid.querySelectorAll('input,.ce-amount')].map(x => x.getBoundingClientRect());
        return !model.height || model.bottom > price.top || price.bottom > amount.top || bid.scrollWidth > bid.clientWidth + 1;
      });
    }));
    assert.equal(overflow, -1, 'Overlapping supplier fields on line ' + (overflow + 1) + ' at ' + width);
  }
  assert.equal(await rate.inputValue(), '12345666');
  await page.setViewportSize(size || { width: 1280, height: 800 });
  await page.getByRole('button', { name: 'Discard', exact: true }).click();
  console.log('88-line, three-supplier draft retained rate focus and values at 1440/1280/640 CSS px.');
}
