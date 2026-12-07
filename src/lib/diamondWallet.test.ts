import assert from 'node:assert/strict';
import test from 'node:test';
import { quoteDiamonds, diamondPackages, dispatchPricing, dispatchPrice, marketDiamondPrice } from './diamondWallet';

test('six shop products are unique and only the two high denominations pay into VIP', () => {
  assert.deepEqual(diamondPackages.map(p => p.amount), [6, 50, 100, 200, 500, 1000]);
  assert.deepEqual(diamondPackages.filter(p => p.vip).map(p => p.amount), [500, 1000]);
  assert.equal(new Set(diamondPackages.map(p => p.url)).size, 6);
});

test('whole order uses VIP at exactly the discount threshold', () => {
  for (const [hours, price] of [[24,441],[9,531],[3,621]]) {
    assert.deepEqual(quoteDiamonds(dispatchPrice(hours), 5000, price, true), { ordinary: 0, vip: price, payable: price, affordable: true });
  }
});

test('one cent below threshold pays list price, spending ordinary first', () => {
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
