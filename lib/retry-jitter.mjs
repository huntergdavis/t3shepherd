const minimumFactor = 0.75;

export function boundedRetryJitter(delayMs, random = Math.random) {
  const sample = random();
  const unit = Number.isFinite(sample) ? Math.max(0, Math.min(1, sample)) : 0.5;
  return Math.round(delayMs * (minimumFactor + (1 - minimumFactor) * unit));
}
