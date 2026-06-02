type BidRuleInput = {
  amount: number;
  currentPrice: number;
  minIncrement: number;
  capPrice?: number | null;
  startTime?: Date | null;
  endTime?: Date | null;
  autoExtendSec?: number | null;
  autoExtendCount?: number | null;
  maxAutoExtendCount?: number | null;
  maxDurationSec?: number | null;
  now?: Date;
};

export function calculateBidUpdate({
  amount,
  currentPrice,
  minIncrement,
  capPrice,
  startTime,
  endTime,
  autoExtendSec = 15,
  autoExtendCount = 0,
  maxAutoExtendCount = 10,
  maxDurationSec,
  now = new Date()
}: BidRuleInput) {
  const roundedAmount = Math.round(amount);
  const minAmount = currentPrice + minIncrement;
  const nextAmount = capPrice ? Math.min(roundedAmount, capPrice) : roundedAmount;

  if (nextAmount < minAmount) {
    throw new Error(`出价需不低于 ${minAmount}`);
  }

  const autoExtendMs = Math.max(0, autoExtendSec ?? 15) * 1000;
  const currentExtendCount = Math.max(0, autoExtendCount ?? 0);
  const extendLimit = Math.max(0, maxAutoExtendCount ?? 10);
  const maxDurationMs = maxDurationSec && maxDurationSec > 0 ? maxDurationSec * 1000 : null;
  const maxEndTime = startTime && maxDurationMs ? new Date(startTime.getTime() + maxDurationMs) : null;
  const capReached = Boolean(capPrice && nextAmount >= capPrice);
  const isInProtectionWindow = Boolean(endTime && endTime.getTime() - now.getTime() <= autoExtendMs);
  const canExtend = !capReached && autoExtendMs > 0 && endTime && isInProtectionWindow && currentExtendCount < extendLimit;
  let nextEndTime = endTime ?? null;
  let nextAutoExtendCount = currentExtendCount;

  if (canExtend && endTime) {
    const candidateEndTime = new Date(endTime.getTime() + autoExtendMs);
    const cappedEndTime = maxEndTime && candidateEndTime.getTime() > maxEndTime.getTime()
      ? maxEndTime
      : candidateEndTime;

    if (cappedEndTime.getTime() > endTime.getTime()) {
      nextEndTime = cappedEndTime;
      nextAutoExtendCount += 1;
    }
  }

  return {
    amount: nextAmount,
    capReached,
    nextEndTime,
    nextAutoExtendCount
  };
}
