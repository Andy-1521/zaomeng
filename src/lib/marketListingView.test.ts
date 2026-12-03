import assert from 'node:assert/strict';
import { test } from 'node:test';
import { marketListingView } from './marketListingView';

test('a seller sees the completed purchase count even for zero sales or a delisted item', () => {
  for (const purchaseCount of [0, 2]) {
    const listing = { id: 'art', sellerId: 'seller', status: 'delisted', purchaseCount };
    assert.equal(marketListingView(listing, 'seller').purchaseCount, purchaseCount);
    assert.equal(marketListingView(listing, 'visitor').purchaseCount, undefined);
    assert.equal(marketListingView(listing, null).purchaseCount, undefined);
  }
});
