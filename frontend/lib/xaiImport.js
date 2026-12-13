// Only the import dialog needs the selection. Reports always use one xAI client.
export function xaiSelection(products, selected) {
  const groups = products.filter((group) => selected.includes(group.id));
  const active = groups.filter((group) => group.requests > 0);
  const sum = (key) => groups.reduce((total, group) => total + group[key], 0);
  return {
    requests: sum('requests'), duplicates: sum('duplicates'), totalTokens: sum('totalTokens'),
    costUsd: sum('costUsd'), pricedRequests: sum('pricedRequests'),
    unpricedModels: [...new Set(groups.flatMap((group) => group.unpricedModels))],
    firstAt: active.length ? Math.min(...active.map((group) => group.firstAt)) : null,
    latestAt: active.length ? Math.max(...active.map((group) => group.latestAt)) : null,
  };
}

// Use the resolved catalog ID so an explicit user override for the bot
// endpoint is never labelled as an Opus estimate.
export function xaiRateLabel(rate, tx) {
  if (rate?.client !== 'xai' || (!rate.source && !rate.variableRates)) return null;
  if (rate.model === 'grok-bot-default' && rate.modelId?.split('/').at(-1) === 'claude-opus-5-5') return tx('xaiOpusPrice');
  if (rate.model === 'grok-build-latest') return tx('xaiBuildPrice');
  return null;
}
