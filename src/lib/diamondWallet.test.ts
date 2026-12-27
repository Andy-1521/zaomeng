import assert from 'node:assert/strict';
import test from 'node:test';
import { quoteDiamonds, diamondPackages, dispatchPricing, dispatchPrice, marketDiamondPrice } from './diamondWallet';

test('six shop products are unique and only the two high denominations pay into VIP', () => {
  assert.deepEqual(diamondPackages.map(p => p.amount), [6, 50, 100, 200, 500, 1000]);
  assert.deepEqual(diamondPackages.filter(p => p.vip).map(p => p.amount), [500, 1000]);
  assert.equal(new Set(diamondPackages.map(p => p.url)).size, 6);
});

test('every dispatch tier costs one diamond less for ordinary and VIP orders', () => {
  for (const [hours, oldList, oldVip] of [[24,490,441],[9,590,531],[3,690,621]]) {
    assert.equal(dispatchPrice(hours), oldList - 100);
    for (const listing of [true, false]) {
      const fee = listing ? 0 : 50;
      const list = oldList - 100 + fee, vip = oldVip - 100 + fee;
      assert.deepEqual(dispatchPricing(hours, listing), { list, vip });
      assert.deepEqual(quoteDiamonds(list, 5000, vip, true, vip), { ordinary: 0, vip, payable: vip, affordable: true });
      assert.deepEqual(quoteDiamonds(list, list, vip - 1, true, vip), { ordinary: list, vip: 0, payable: list, affordable: true });
      assert.equal(quoteDiamonds(list, 0, vip - 1, true, vip).affordable, false);
    }
  }
  assert.throws(() => dispatchPricing(12, true), /交付时效无效/);
});

test('market purchases still use a ten percent discount and spend ordinary first below the threshold', () => {
  assert.equal(quoteDiamonds(490, 100, 441, true).payable, 441);
  assert.deepEqual(quoteDiamonds(490, 100, 440, true), { ordinary: 100, vip: 390, payable: 490, affordable: true });
  assert.equal(quoteDiamonds(490, 0, 440, true).affordable, false);
  assert.deepEqual(quoteDiamonds(100, 60, 1000, false), { ordinary: 60, vip: 40, payable: 100, affordable: true });
  assert.equal(marketDiamondPrice(50), 125);
});

test('licensing changes the ordinary and VIP price by fifty cents for each delivery tier', () => {
  for (const hours of [24,9,3]) {
    const shared = dispatchPricing(hours,true);
    const privatePrice = dispatchPricing(hours,false);
    assert.equal(privatePrice.list - shared.list,50);
    assert.equal(privatePrice.vip - shared.vip,50);
    assert.equal(quoteDiamonds(privatePrice.list,0,privatePrice.vip,true,privatePrice.vip).payable,privatePrice.vip);
  }
});
