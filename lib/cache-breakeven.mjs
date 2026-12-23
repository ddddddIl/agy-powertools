export const DEFAULT_TTL_SEC = 300;
export const DEFAULT_KEEPALIVE_LEAD_SEC = 60;
export const DEFAULT_DELIVERY_COMP_SEC = 5;
export const MAX_DELIVERY_COMP_SEC = 20;
export const DEFAULT_MIN_REMAIN_SEC = 15;
export const GEMINI_CACHE_READ_RATIO = 0.05;
export const GEMINI_CACHE_MISS_RATIO = 1;
export const GEMINI_OUTPUT_RATIO = 5;
export const KEEPALIVE_FIXED_OVERHEAD_EQUIV = 1000;
export const DEFAULT_BREAKEVEN_WINDOW_TOKENS = 512000;
export const BREAKEVEN_CONTEXT_TICKS = Object.freeze([0, 5000, 10000, 30000, 100000, 256000, DEFAULT_BREAKEVEN_WINDOW_TOKENS]);

export function computeEffectiveTriggerWindow({
  ttlSec = DEFAULT_TTL_SEC,
  leadSec = DEFAULT_KEEPALIVE_LEAD_SEC,
  deliveryCompSec = DEFAULT_DELIVERY_COMP_SEC,
  minRemainSec = DEFAULT_MIN_REMAIN_SEC
} = {}) {
  const safeNumber = (value, fallback = 0) => {
    const num = Number(value);
    return Number.isFinite(num) ? num : fallback;
  };
  const parsedTtl = safeNumber(ttlSec, DEFAULT_TTL_SEC);
  const flooredTtl = Math.floor(parsedTtl);
  const safeTtl = flooredTtl >= 1 ? flooredTtl : DEFAULT_TTL_SEC;
  const rawLead = Number(leadSec);
  const safeLead = Number.isFinite(rawLead) && rawLead > 0 ? rawLead : DEFAULT_KEEPALIVE_LEAD_SEC;
  const effectiveLeadSec = Math.min(safeLead, Math.max(5, Math.floor(safeTtl * 0.5)));
  const rawDelivery = Number(deliveryCompSec);
  const delivery = Number.isFinite(rawDelivery) && rawDelivery >= 0 ? rawDelivery : DEFAULT_DELIVERY_COMP_SEC;
  const safeDeliveryCompSec = Math.min(MAX_DELIVERY_COMP_SEC, delivery);
  const rawMinRemain = Number(minRemainSec);
  const configuredMinRemainSec = Number.isFinite(rawMinRemain) && rawMinRemain >= 0 ? rawMinRemain : DEFAULT_MIN_REMAIN_SEC;
  const maxTriggerLeadSec = Math.max(5, Math.floor(safeTtl * 0.75));
  const effectiveTriggerLeadSec = Math.min(maxTriggerLeadSec, effectiveLeadSec + safeDeliveryCompSec);
  const effectiveMinRemainSec = Math.min(configuredMinRemainSec, Math.max(0, Math.floor(effectiveTriggerLeadSec) - 1));
  return {
    ttlSec: safeTtl,
    leadSec: safeLead,
    effectiveLeadSec,
    deliveryCompSec: safeDeliveryCompSec,
    effectiveTriggerLeadSec,
    minRemainSec: effectiveMinRemainSec,
    configuredMinRemainSec
  };
}

export function keepaliveBreakEvenCount(contextTokens, options = {}) {
  const { fixedOverhead = KEEPALIVE_FIXED_OVERHEAD_EQUIV, readRatio = GEMINI_CACHE_READ_RATIO } = options ?? {};
  const context = Number(contextTokens);
  if (!Number.isFinite(context) || context <= 0) return 0;
  const rawOverhead = Number(fixedOverhead);
  const rawRatio = Number(readRatio);
  const overhead = Number.isFinite(rawOverhead) && rawOverhead >= 0 ? rawOverhead : KEEPALIVE_FIXED_OVERHEAD_EQUIV;
  const ratio = Number.isFinite(rawRatio) && rawRatio >= 0 && rawRatio < 1 ? rawRatio : GEMINI_CACHE_READ_RATIO;
  const denominator = ratio * context + overhead;
  if (!(denominator > 0)) return 0;
  const count = Math.floor(((1 - ratio) * context) / denominator);
  return count > 0 ? count : 0;
}

export function minimumContextForKeepaliveCount(k, options = {}) {
  const { fixedOverhead = KEEPALIVE_FIXED_OVERHEAD_EQUIV, readRatio = GEMINI_CACHE_READ_RATIO } = options ?? {};
  const rawCount = Number(k);
  if (!Number.isFinite(rawCount) || rawCount <= 0) return 0;
  const target = Math.floor(rawCount);
  if (target <= 0) return 0;
  const rawOverhead = Number(fixedOverhead);
  const rawRatio = Number(readRatio);
  const overhead = Number.isFinite(rawOverhead) && rawOverhead >= 0 ? rawOverhead : KEEPALIVE_FIXED_OVERHEAD_EQUIV;
  const ratio = Number.isFinite(rawRatio) && rawRatio >= 0 && rawRatio < 1 ? rawRatio : GEMINI_CACHE_READ_RATIO;
  const denominator = 1 - ratio - target * ratio;
  if (!(denominator > 0)) return null;
  const rawContext = (target * overhead) / denominator;
  if (!Number.isFinite(rawContext)) return null;
  const params = { fixedOverhead: overhead, readRatio: ratio };
  let candidate = Math.max(0, Math.ceil(rawContext));
  let guard = 0;
  while (candidate > 0 && keepaliveBreakEvenCount(candidate - 1, params) >= target && guard < 64) {
    candidate -= 1;
    guard += 1;
  }
  while (keepaliveBreakEvenCount(candidate, params) < target && guard < 128) {
    candidate += 1;
    guard += 1;
  }
  return candidate;
}

export function mapContextToFraction(contextTokens, ticks = BREAKEVEN_CONTEXT_TICKS) {
  const source = Array.isArray(ticks) ? ticks : BREAKEVEN_CONTEXT_TICKS;
  const values = [];
  for (const tick of source) {
    const num = Number(tick);
    if (Number.isFinite(num)) values.push(num);
  }
  const valid = values.length >= 2 && values.every((value, index) => index === 0 || value > values[index - 1]);
  const scale = valid ? values : [...BREAKEVEN_CONTEXT_TICKS];
  const rawContext = Number(contextTokens);
  const context = Number.isNaN(rawContext) ? scale[0] : rawContext;
  if (context <= scale[0]) return 0;
  const lastIndex = scale.length - 1;
  if (context >= scale[lastIndex]) return 1;
  let segment = lastIndex - 1;
  for (let index = 0; index < lastIndex; index += 1) {
    if (context <= scale[index + 1]) {
      segment = index;
      break;
    }
  }
  const span = scale[segment + 1] - scale[segment];
  const local = span > 0 ? (context - scale[segment]) / span : 0;
  const fraction = (segment + local) / lastIndex;
  return Math.min(1, Math.max(0, fraction));
}

export function mapFractionToContext(fraction, ticks = BREAKEVEN_CONTEXT_TICKS) {
  const source = Array.isArray(ticks) ? ticks : BREAKEVEN_CONTEXT_TICKS;
  const values = [];
  for (const tick of source) {
    const num = Number(tick);
    if (Number.isFinite(num)) values.push(num);
  }
  const valid = values.length >= 2 && values.every((value, index) => index === 0 || value > values[index - 1]);
  const scale = valid ? values : [...BREAKEVEN_CONTEXT_TICKS];
  const rawFraction = Number(fraction);
  const clamped = Number.isNaN(rawFraction) ? 0 : Math.min(1, Math.max(0, rawFraction));
  const lastIndex = scale.length - 1;
  if (clamped <= 0) return scale[0];
  if (clamped >= 1) return scale[lastIndex];
  const scaled = clamped * lastIndex;
  const nearest = Math.round(scaled);
  if (Math.abs(scaled - nearest) < 1e-9) return scale[Math.min(lastIndex, Math.max(0, nearest))];
  const segment = Math.floor(scaled);
  const local = scaled - segment;
  return scale[segment] + local * (scale[segment + 1] - scale[segment]);
}

export function computeBreakevenModel(options = {}) {
  const {
    ttlMinutes = 5,
    leadSec = 60,
    maxCount = 1,
    minTokens = 10000,
    deliveryCompSec
  } = options ?? {};
  const rawTtlMinutes = Number(ttlMinutes);
  const safeTtlMinutes = Number.isFinite(rawTtlMinutes) && rawTtlMinutes > 0 ? rawTtlMinutes : 5;
  const rawLeadSec = Number(leadSec);
  const safeLeadSec = Number.isFinite(rawLeadSec) && rawLeadSec > 0 ? rawLeadSec : 60;
  const rawMaxCount = Number(maxCount);
  const safeMaxCount = Number.isFinite(rawMaxCount) ? Math.min(99, Math.max(0, Math.floor(rawMaxCount))) : 1;
  const rawMinTokens = Number(minTokens);
  const safeMinTokens = Number.isFinite(rawMinTokens) ? Math.min(DEFAULT_BREAKEVEN_WINDOW_TOKENS, Math.max(0, Math.floor(rawMinTokens))) : 10000;
  const window = computeEffectiveTriggerWindow({
    ttlSec: safeTtlMinutes * 60,
    leadSec: safeLeadSec,
    deliveryCompSec
  });
  const ttlSec = window.ttlSec;
  const intervalSec = ttlSec - window.effectiveTriggerLeadSec;
  const capSec = safeMaxCount * intervalSec + ttlSec;
  const yMaxTokens = DEFAULT_BREAKEVEN_WINDOW_TOKENS;
  const breakEvenBreakpoints = [];
  for (let keepaliveCount = 1; keepaliveCount <= 10000; keepaliveCount += 1) {
    const contextTokens = minimumContextForKeepaliveCount(keepaliveCount);
    if (contextTokens === null || contextTokens > yMaxTokens) break;
    breakEvenBreakpoints.push({
      keepaliveCount,
      contextTokens,
      timeSec: keepaliveCount * intervalSec + ttlSec
    });
  }
  const niceSteps = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1200, 1800, 3600, 7200, 14400, 43200, 86400, 172800, 259200, 432000, 864000];
  const lastBreakpoint = breakEvenBreakpoints[breakEvenBreakpoints.length - 1];
  const maxProfitableEndSec = lastBreakpoint ? (lastBreakpoint.keepaliveCount + 1) * intervalSec : ttlSec;
  const rawMaxMinutes = Math.max(90, (capSec / 60) * 1.15, (maxProfitableEndSec / 60) * 1.15);
  let step = niceSteps[niceSteps.length - 1];
  let matched = false;
  for (const candidate of niceSteps) {
    if (Math.ceil(rawMaxMinutes / candidate) <= 8) {
      step = candidate;
      matched = true;
      break;
    }
  }
  if (!matched) {
    while (Math.ceil(rawMaxMinutes / step) > 8) step *= 2;
  }
  const xMaxMinutes = Math.ceil(rawMaxMinutes / step) * step;
  const xMaxSec = xMaxMinutes * 60;
  const xTicksMinutes = [];
  const tickIntervals = Math.round(xMaxMinutes / step);
  for (let index = 0; index <= tickIntervals; index += 1) xTicksMinutes.push(index * step);
  const thresholdCount = keepaliveBreakEvenCount(safeMinTokens);
  return {
    ttlMinutes: safeTtlMinutes,
    leadSec: safeLeadSec,
    maxCount: safeMaxCount,
    minTokens: safeMinTokens,
    ttlSec,
    effectiveLeadSec: window.effectiveLeadSec,
    deliveryCompSec: window.deliveryCompSec,
    effectiveTriggerLeadSec: window.effectiveTriggerLeadSec,
    minRemainSec: window.minRemainSec,
    intervalSec,
    capSec,
    fixedOverheadEquiv: KEEPALIVE_FIXED_OVERHEAD_EQUIV,
    cacheReadRatio: GEMINI_CACHE_READ_RATIO,
    cacheMissRatio: GEMINI_CACHE_MISS_RATIO,
    outputRatio: GEMINI_OUTPUT_RATIO,
    contextTicks: [...BREAKEVEN_CONTEXT_TICKS],
    yMaxTokens,
    xMaxMinutes,
    xMaxSec,
    xTicksMinutes,
    breakEvenMinContext: minimumContextForKeepaliveCount(1),
    breakEvenBreakpoints,
    summary: {
      intervalSec,
      capSec,
      thresholdCount,
      thresholdTimeSec: thresholdCount > 0 ? thresholdCount * intervalSec + ttlSec : 0
    }
  };
}

export function evaluateBreakevenPoint(model, tSec, contextTokens) {
  const source = model ?? {};
  const rawTtlSec = Number(source.ttlSec);
  const ttlSec = Number.isFinite(rawTtlSec) ? rawTtlSec : 0;
  const rawIntervalSec = Number(source.intervalSec);
  const intervalSec = Number.isFinite(rawIntervalSec) ? rawIntervalSec : 0;
  const rawCapSec = Number(source.capSec);
  const capSec = Number.isFinite(rawCapSec) ? rawCapSec : 0;
  const rawMaxCount = Number(source.maxCount);
  const maxCount = Number.isFinite(rawMaxCount) ? Math.max(0, rawMaxCount) : 0;
  const rawMinTokens = Number(source.minTokens);
  const minTokens = Number.isFinite(rawMinTokens) ? rawMinTokens : 0;
  const rawT = Number(tSec);
  const t = Number.isFinite(rawT) ? Math.max(0, rawT) : 0;
  const rawContext = Number(contextTokens);
  const context = Number.isFinite(rawContext) ? Math.max(0, rawContext) : 0;
  const breakEvenCount = keepaliveBreakEvenCount(context);
  const maxUsefulTimeSec = breakEvenCount > 0 ? breakEvenCount * intervalSec + ttlSec : 0;
  let keepaliveCount = 0;
  if (maxCount > 0 && context >= minTokens && intervalSec > 0) {
    keepaliveCount = Math.max(0, Math.min(maxCount, Math.floor(t / intervalSec)));
  }
  let zone;
  if (context < minTokens || maxCount === 0 || t < intervalSec) zone = 'no-trigger';
  else if (maxCount >= 1 && t <= ttlSec) zone = 'early-waste';
  else if (t > ttlSec && t <= capSec) zone = keepaliveCount <= breakEvenCount ? 'worth-it' : 'over-loss';
  else if (t > capSec) zone = 'expired-after-cap';
  else zone = 'no-trigger';
  const costTokens = keepaliveCount * (GEMINI_CACHE_READ_RATIO * context + KEEPALIVE_FIXED_OVERHEAD_EQUIV);
  let netSaveTokens;
  if (zone === 'worth-it' || zone === 'over-loss') {
    netSaveTokens = (1 - GEMINI_CACHE_READ_RATIO) * context - costTokens;
  } else if (zone === 'early-waste' || zone === 'expired-after-cap') {
    netSaveTokens = -costTokens;
  } else {
    netSaveTokens = 0;
  }
  const savedTokens = Math.max(0, netSaveTokens);
  const wastedTokens = Math.max(0, -netSaveTokens);
  const savePercent = context > 0 ? Math.round((netSaveTokens / context) * 1000) / 10 : 0;
  return {
    tSec: t,
    tMinutes: t / 60,
    contextTokens: context,
    zone,
    keepaliveCount,
    breakEvenCount,
    netSaveTokens,
    savedTokens,
    wastedTokens,
    costTokens,
    savePercent,
    maxUsefulTimeSec,
    maxUsefulTimeMinutes: maxUsefulTimeSec / 60
  };
}

export function computeBreakevenLayout(model) {
  const source = model ?? {};
  const rawMaxCount = Number(source.maxCount);
  const maxCount = Number.isFinite(rawMaxCount) ? Math.max(0, Math.floor(rawMaxCount)) : 0;
  const rawIntervalSec = Number(source.intervalSec);
  const intervalSec = Number.isFinite(rawIntervalSec) ? rawIntervalSec : 0;
  const rawTtlSec = Number(source.ttlSec);
  const ttlSec = Number.isFinite(rawTtlSec) ? rawTtlSec : 0;
  const rawCapSec = Number(source.capSec);
  const capSec = Number.isFinite(rawCapSec) ? rawCapSec : 0;
  const rawXMaxSec = Number(source.xMaxSec);
  const xMaxSec = Number.isFinite(rawXMaxSec) ? Math.max(0, rawXMaxSec) : 0;
  if (maxCount === 0 || xMaxSec <= 0) {
    return {
      xMaxSec,
      segments: [{
        fromSec: 0,
        toSec: xMaxSec,
        phase: 'inactive',
        keepaliveCount: 0,
        minContextForBenefit: null
      }]
    };
  }
  const cuts = [0, xMaxSec];
  for (const point of [intervalSec, ttlSec, capSec]) {
    if (Number.isFinite(point) && point >= 0 && point <= xMaxSec) cuts.push(point);
  }
  if (intervalSec > 0) {
    const maxSteps = Math.min(100000, Math.floor(xMaxSec / intervalSec));
    for (let k = 1; k <= maxSteps; k += 1) {
      const point = k * intervalSec;
      if (point >= xMaxSec) break;
      cuts.push(point);
    }
  }
  const unique = Array.from(new Set(cuts)).sort((a, b) => a - b);
  const segments = [];
  for (let index = 0; index < unique.length - 1; index += 1) {
    const fromSec = unique[index];
    const toSec = unique[index + 1];
    if (!(toSec > fromSec)) continue;
    let phase;
    if (toSec <= intervalSec) phase = 'before-first';
    else if (toSec <= ttlSec) phase = 'early';
    else if (fromSec >= capSec) phase = 'after-cap';
    else if (fromSec >= ttlSec && toSec <= capSec) phase = 'active';
    else if (toSec <= capSec) phase = 'active';
    else phase = 'after-cap';
    let keepaliveCount = 0;
    if (phase === 'early' || phase === 'active') {
      const rawCount = intervalSec > 0 ? Math.floor(fromSec / intervalSec) : 1;
      keepaliveCount = Math.min(maxCount, Math.max(1, rawCount));
    } else if (phase === 'after-cap') {
      keepaliveCount = maxCount;
    }
    const minContextForBenefit = phase === 'active'
      ? minimumContextForKeepaliveCount(keepaliveCount)
      : null;
    segments.push({ fromSec, toSec, phase, keepaliveCount, minContextForBenefit });
  }
  return { xMaxSec, segments };
}
