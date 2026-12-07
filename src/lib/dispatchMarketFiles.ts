export const defaultDispatchMarketPriceCents = 125;

// These references are created exclusively from delivered database records.
// Public market views always replace them with an entitlement-checked endpoint.
const filePrefix = 'dispatch-market-file:';
const compositePrefix = 'dispatch-market-composite:';

export function dispatchMarketFile(key: string) {
  return filePrefix + key;
}

export function dispatchMarketComposite(key: string) {
  return compositePrefix + key;
}

export function dispatchMarketFileKey(value: string) {
  return value.startsWith(filePrefix) ? value.slice(filePrefix.length) : null;
}

export function dispatchMarketCompositeKey(value: string) {
  return value.startsWith(compositePrefix) ? value.slice(compositePrefix.length) : null;
}
