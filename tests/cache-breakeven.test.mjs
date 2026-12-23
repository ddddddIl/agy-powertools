import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  BREAKEVEN_CONTEXT_TICKS,
  DEFAULT_DELIVERY_COMP_SEC,
  DEFAULT_KEEPALIVE_LEAD_SEC,
  DEFAULT_MIN_REMAIN_SEC,
  DEFAULT_TTL_SEC,
  GEMINI_CACHE_MISS_RATIO,
  GEMINI_CACHE_READ_RATIO,
  GEMINI_OUTPUT_RATIO,
  KEEPALIVE_FIXED_OVERHEAD_EQUIV,
  MAX_DELIVERY_COMP_SEC,
  computeBreakevenLayout,
  computeBreakevenModel,
  computeEffectiveTriggerWindow,
  evaluateBreakevenPoint,
  keepaliveBreakEvenCount,
  mapContextToFraction,
  mapFractionToContext,
  minimumContextForKeepaliveCount
} from '../lib/cache-breakeven.mjs';
import * as keepalive from '../lib/cache-keepalive.mjs';

const DEFAULT_BREAKEVEN_BREAKPOINTS = [
  { keepaliveCount: 1, contextTokens: 1112, timeSec: 535 },
  { keepaliveCount: 2, contextTokens: 2353, timeSec: 770 },
  { keepaliveCount: 3, contextTokens: 3750, timeSec: 1005 },
  { keepaliveCount: 4, contextTokens: 5334, timeSec: 1240 },
  { keepaliveCount: 5, contextTokens: 7143, timeSec: 1475 },
  { keepaliveCount: 6, contextTokens: 9231, timeSec: 1710 },
  { keepaliveCount: 7, contextTokens: 11667, timeSec: 1945 },
  { keepaliveCount: 8, contextTokens: 14546, timeSec: 2180 },
  { keepaliveCount: 9, contextTokens: 18000, timeSec: 2415 },
  { keepaliveCount: 10, contextTokens: 22223, timeSec: 2650 },
  { keepaliveCount: 11, contextTokens: 27500, timeSec: 2885 },
  { keepaliveCount: 12, contextTokens: 34286, timeSec: 3120 },
  { keepaliveCount: 13, contextTokens: 43334, timeSec: 3355 },
  { keepaliveCount: 14, contextTokens: 56000, timeSec: 3590 },
  { keepaliveCount: 15, contextTokens: 75000, timeSec: 3825 },
  { keepaliveCount: 16, contextTokens: 106667, timeSec: 4060 },
  { keepaliveCount: 17, contextTokens: 170000, timeSec: 4295 },
  { keepaliveCount: 18, contextTokens: 360000, timeSec: 4530 }
];

test('纯计算模块导出固定计费常量与刻度且不包含 import', () => {
  assert.equal(DEFAULT_TTL_SEC, 300);
  assert.equal(DEFAULT_KEEPALIVE_LEAD_SEC, 60);
  assert.equal(DEFAULT_DELIVERY_COMP_SEC, 5);
  assert.equal(MAX_DELIVERY_COMP_SEC, 20);
  assert.equal(DEFAULT_MIN_REMAIN_SEC, 15);
  assert.equal(GEMINI_CACHE_READ_RATIO, 0.05);
  assert.equal(GEMINI_CACHE_MISS_RATIO, 1);
  assert.equal(GEMINI_OUTPUT_RATIO, 5);
  assert.equal(KEEPALIVE_FIXED_OVERHEAD_EQUIV, 1000);
  assert.deepEqual(BREAKEVEN_CONTEXT_TICKS, [0, 5000, 10000, 30000, 100000, 256000, 512000]);
  assert.equal(Object.isFrozen(BREAKEVEN_CONTEXT_TICKS), true);
  const source = readFileSync(new URL('../lib/cache-breakeven.mjs', import.meta.url), 'utf8');
  assert.equal(/^\s*import[\s{*"']/m.test(source), false);
});

test('cache-keepalive 重新导出同一份触发窗口实现', () => {
  assert.equal(keepalive.computeEffectiveTriggerWindow, computeEffectiveTriggerWindow);
  assert.equal(keepalive.DEFAULT_KEEPALIVE_LEAD_SEC, DEFAULT_KEEPALIVE_LEAD_SEC);
  assert.equal(keepalive.DEFAULT_DELIVERY_COMP_SEC, DEFAULT_DELIVERY_COMP_SEC);
  assert.equal(keepalive.MAX_DELIVERY_COMP_SEC, MAX_DELIVERY_COMP_SEC);
  assert.equal(keepalive.DEFAULT_MIN_REMAIN_SEC, DEFAULT_MIN_REMAIN_SEC);
  assert.deepEqual(computeEffectiveTriggerWindow(), {
    ttlSec: 300,
    leadSec: 60,
    effectiveLeadSec: 60,
    deliveryCompSec: 5,
    effectiveTriggerLeadSec: 65,
    minRemainSec: 15,
    configuredMinRemainSec: 15
  });
});

test('默认模型数值、坐标、摘要与保本断点一致', () => {
  const model = computeBreakevenModel();
  assert.equal(model.ttlMinutes, 5);
  assert.equal(model.leadSec, 60);
  assert.equal(model.maxCount, 1);
  assert.equal(model.minTokens, 10000);
  assert.equal(model.ttlSec, 300);
  assert.equal(model.effectiveLeadSec, 60);
  assert.equal(model.deliveryCompSec, 5);
  assert.equal(model.effectiveTriggerLeadSec, 65);
  assert.equal(model.minRemainSec, 15);
  assert.equal(model.intervalSec, 235);
  assert.equal(model.capSec, 535);
  assert.equal(model.fixedOverheadEquiv, 1000);
  assert.equal(model.cacheReadRatio, 0.05);
  assert.equal(model.cacheMissRatio, 1);
  assert.equal(model.outputRatio, 5);
  assert.deepEqual(model.contextTicks, [0, 5000, 10000, 30000, 100000, 256000, 512000]);
  assert.notEqual(model.contextTicks, BREAKEVEN_CONTEXT_TICKS);
  assert.equal(model.yMaxTokens, 512000);
  assert.equal(model.xMaxMinutes, 90);
  assert.equal(model.xMaxSec, 5400);
  assert.deepEqual(model.xTicksMinutes, [0, 15, 30, 45, 60, 75, 90]);
  assert.equal(model.breakEvenMinContext, 1112);
  assert.deepEqual(model.summary, {
    intervalSec: 235,
    capSec: 535,
    thresholdCount: 6,
    thresholdTimeSec: 1710
  });
  assert.equal(model.breakEvenBreakpoints.length, 18);
  assert.deepEqual(model.breakEvenBreakpoints, DEFAULT_BREAKEVEN_BREAKPOINTS);
});

test('多组参数联动调整触发间隔与最长保活时长', () => {
  const tenMinutes = computeBreakevenModel({ ttlMinutes: 10, leadSec: 90 });
  assert.equal(tenMinutes.ttlSec, 600);
  assert.equal(tenMinutes.effectiveLeadSec, 90);
  assert.equal(tenMinutes.effectiveTriggerLeadSec, 95);
  assert.equal(tenMinutes.intervalSec, 505);
  assert.equal(tenMinutes.capSec, 1105);
  assert.equal(tenMinutes.summary.intervalSec, 505);
  assert.equal(tenMinutes.summary.capSec, 1105);

  const oneMinute = computeBreakevenModel({ ttlMinutes: 1, leadSec: 180 });
  assert.equal(oneMinute.ttlSec, 60);
  assert.equal(oneMinute.effectiveLeadSec, 30);
  assert.equal(oneMinute.effectiveTriggerLeadSec, 35);
  assert.equal(oneMinute.intervalSec, 25);
  assert.equal(oneMinute.capSec, 85);
  assert.equal(oneMinute.xMaxMinutes, 10);
  assert.equal(oneMinute.xMaxSec, 600);
  assert.deepEqual(oneMinute.xTicksMinutes, [0, 2, 4, 6, 8, 10]);

  const lowLead = computeBreakevenModel({ ttlMinutes: 5, leadSec: 30 });
  const highLead = computeBreakevenModel({ ttlMinutes: 5, leadSec: 120 });
  assert.equal(lowLead.effectiveTriggerLeadSec, 35);
  assert.equal(highLead.effectiveTriggerLeadSec, 125);
  assert.ok(highLead.intervalSec < lowLead.intervalSec);
  assert.ok(highLead.capSec > highLead.ttlSec);

  const shortTtl = computeBreakevenModel({ ttlMinutes: 3, leadSec: 60 });
  const longTtl = computeBreakevenModel({ ttlMinutes: 12, leadSec: 60 });
  assert.ok(longTtl.ttlSec > shortTtl.ttlSec);
  assert.ok(longTtl.intervalSec > shortTtl.intervalSec);
  assert.ok(longTtl.capSec > shortTtl.capSec);
});

test('maxCount 控制最长保活时长且为 0 时不触发续温', () => {
  const m1 = computeBreakevenModel();
  const m2 = computeBreakevenModel({ maxCount: 2 });
  const m5 = computeBreakevenModel({ maxCount: 5 });
  const m0 = computeBreakevenModel({ maxCount: 0 });
  assert.equal(m1.capSec, 535);
  assert.equal(m2.capSec, 770);
  assert.equal(m5.capSec, 1475);
  assert.equal(m0.capSec, m0.ttlSec);
  assert.equal(m0.capSec, 300);
  assert.equal(m0.summary.capSec, 300);
  assert.equal(m0.maxCount, 0);
  for (const t of [0, 235, 300, 535, 1000, 5000]) {
    const point = evaluateBreakevenPoint(m0, t, 200000);
    assert.equal(point.zone, 'no-trigger', String(t));
    assert.equal(point.keepaliveCount, 0, String(t));
    assert.equal(point.netSaveTokens, 0);
    assert.equal(point.costTokens, 0);
  }
});

test('横轴范围按易读步长向上取整', () => {
  const model = computeBreakevenModel({ maxCount: 10 });
  assert.equal(model.capSec, 2650);
  assert.equal(model.xMaxMinutes, 90);
  assert.equal(model.xMaxSec, 5400);
  assert.deepEqual(model.xTicksMinutes, [0, 15, 30, 45, 60, 75, 90]);
  const big = computeBreakevenModel({ ttlMinutes: 60, maxCount: 99 });
  assert.ok(big.xMaxMinutes >= (big.capSec / 60) * 1.15);
  assert.equal(big.xTicksMinutes[0], 0);
  assert.equal(big.xTicksMinutes.at(-1), big.xMaxMinutes);
  assert.equal(big.xMaxSec, big.xMaxMinutes * 60);
  const step = big.xTicksMinutes[1] - big.xTicksMinutes[0];
  assert.equal(big.xMaxMinutes % step, 0);
  assert.ok(big.xTicksMinutes.length >= 5 && big.xTicksMinutes.length <= 9);
});

test('横轴按实际盈利与上限时长自适应而不强制拉到 90 分钟', () => {
  const short = computeBreakevenModel({ ttlMinutes: 1, leadSec: 180 });
  assert.equal(short.xMaxMinutes, 10);
  assert.equal(short.xTicksMinutes.at(-1), 10);
  const compact = computeBreakevenModel({ ttlMinutes: 5, leadSec: 120, maxCount: 1 });
  assert.equal(compact.capSec, 475);
  assert.equal(compact.xMaxMinutes, 70);
  assert.deepEqual(compact.xTicksMinutes, [0, 10, 20, 30, 40, 50, 60, 70]);
  const idle = computeBreakevenModel({ ttlMinutes: 5, leadSec: 120, maxCount: 0 });
  assert.equal(idle.xMaxMinutes, 70);
});

test('理论最多划算续温次数与边界上下文', () => {
  const cases = [
    [0, 0],
    [1111, 0],
    [1112, 1],
    [10000, 6],
    [50000, 13],
    [100000, 15],
    [200000, 17]
  ];
  for (const [context, expected] of cases) {
    assert.equal(keepaliveBreakEvenCount(context), expected, String(context));
  }
  for (const invalid of [-1, -100, NaN, Infinity, -Infinity, undefined, null, 'bad']) {
    assert.equal(keepaliveBreakEvenCount(invalid), 0, String(invalid));
  }
  assert.equal(keepaliveBreakEvenCount('10000'), 6);
  assert.equal(keepaliveBreakEvenCount(10000, null), 6);
  assert.ok(keepaliveBreakEvenCount(10000, { fixedOverhead: 2000 }) < 6);
  assert.ok(keepaliveBreakEvenCount(10000, { readRatio: 0.1 }) < 6);

  assert.equal(minimumContextForKeepaliveCount(0), 0);
  assert.equal(minimumContextForKeepaliveCount(-3), 0);
  assert.equal(minimumContextForKeepaliveCount(NaN), 0);
  assert.equal(minimumContextForKeepaliveCount(1), 1112);
  assert.equal(minimumContextForKeepaliveCount(2), 2353);
  assert.equal(minimumContextForKeepaliveCount(18), 360000);
  assert.equal(keepaliveBreakEvenCount(360000), 18);
  assert.equal(keepaliveBreakEvenCount(359999), 17);
  assert.equal(minimumContextForKeepaliveCount(19), null);
  assert.equal(minimumContextForKeepaliveCount(20), null);
  assert.equal(minimumContextForKeepaliveCount(1, null), 1112);
  for (let k = 1; k <= 18; k += 1) {
    const context = minimumContextForKeepaliveCount(k);
    assert.equal(typeof context, 'number', String(k));
    assert.ok(Number.isInteger(context), String(k));
    assert.ok(keepaliveBreakEvenCount(context) >= k, String(k));
    if (context > 0) assert.ok(keepaliveBreakEvenCount(context - 1) < k, String(k));
  }
});

test('默认参数下五种分区与关键边界归属', () => {
  const model = computeBreakevenModel();
  const context = 10000;
  assert.equal(evaluateBreakevenPoint(model, 0, context).zone, 'no-trigger');
  assert.equal(evaluateBreakevenPoint(model, 234, context).zone, 'no-trigger');
  assert.equal(evaluateBreakevenPoint(model, 234.999, context).zone, 'no-trigger');
  const firstTrigger = evaluateBreakevenPoint(model, 235, context);
  assert.equal(firstTrigger.zone, 'early-waste');
  assert.equal(firstTrigger.keepaliveCount, 1);
  assert.equal(evaluateBreakevenPoint(model, 299, context).zone, 'early-waste');
  const atTtl = evaluateBreakevenPoint(model, 300, context);
  assert.equal(atTtl.zone, 'early-waste');
  assert.equal(atTtl.keepaliveCount, 1);
  const afterTtl = evaluateBreakevenPoint(model, 300.5, context);
  assert.equal(afterTtl.zone, 'worth-it');
  assert.equal(afterTtl.keepaliveCount, 1);
  const atCap = evaluateBreakevenPoint(model, 535, context);
  assert.equal(atCap.zone, 'worth-it');
  assert.equal(atCap.keepaliveCount, 1);
  const afterCap = evaluateBreakevenPoint(model, 535.5, context);
  assert.equal(afterCap.zone, 'expired-after-cap');
  assert.equal(afterCap.keepaliveCount, 1);

  const lowContext = evaluateBreakevenPoint(model, 500, 9999);
  assert.equal(lowContext.zone, 'no-trigger');
  assert.equal(lowContext.keepaliveCount, 0);
  assert.equal(lowContext.costTokens, 0);
  const thresholdContext = evaluateBreakevenPoint(model, 500, 10000);
  assert.equal(thresholdContext.zone, 'worth-it');
  assert.equal(thresholdContext.keepaliveCount, 1);
});

test('多次续温上限下构造续太多次与超上限过期分区', () => {
  const model = computeBreakevenModel({ maxCount: 10 });
  const context = 10000;
  assert.equal(model.capSec, 2650);
  const ttlPoint = evaluateBreakevenPoint(model, 300, context);
  assert.equal(ttlPoint.zone, 'early-waste');
  assert.equal(ttlPoint.keepaliveCount, 1);
  const worthAtSix = evaluateBreakevenPoint(model, 6 * 235, context);
  assert.equal(worthAtSix.zone, 'worth-it');
  assert.equal(worthAtSix.keepaliveCount, 6);
  assert.equal(worthAtSix.breakEvenCount, 6);
  const overLoss = evaluateBreakevenPoint(model, 7 * 235, context);
  assert.equal(overLoss.zone, 'over-loss');
  assert.equal(overLoss.keepaliveCount, 7);
  assert.equal(overLoss.breakEvenCount, 6);
  const atCap = evaluateBreakevenPoint(model, 2650, context);
  assert.equal(atCap.zone, 'over-loss');
  assert.equal(atCap.keepaliveCount, 10);
  const expired = evaluateBreakevenPoint(model, 2651, context);
  assert.equal(expired.zone, 'expired-after-cap');
  assert.equal(expired.keepaliveCount, 10);
  const noTriggerSmallContext = evaluateBreakevenPoint(model, 2651, 5000);
  assert.equal(noTriggerSmallContext.zone, 'no-trigger');
  assert.equal(noTriggerSmallContext.keepaliveCount, 0);
});

test('单点收益测算的净省、浪费与比例', () => {
  const model = computeBreakevenModel();
  const early = evaluateBreakevenPoint(model, 250, 10000);
  assert.equal(early.tMinutes, 250 / 60);
  assert.equal(early.costTokens, 1500);
  assert.equal(early.netSaveTokens, -1500);
  assert.equal(early.savedTokens, 0);
  assert.equal(early.wastedTokens, 1500);
  assert.equal(early.savePercent, -15);
  assert.equal(early.maxUsefulTimeSec, 1710);
  assert.equal(early.maxUsefulTimeMinutes, 28.5);

  const worth = evaluateBreakevenPoint(model, 500, 10000);
  assert.equal(worth.costTokens, 1500);
  assert.equal(worth.netSaveTokens, 8000);
  assert.equal(worth.savedTokens, 8000);
  assert.equal(worth.wastedTokens, 0);
  assert.equal(worth.savePercent, 80);

  const expired = evaluateBreakevenPoint(model, 600, 10000);
  assert.equal(expired.costTokens, 1500);
  assert.equal(expired.netSaveTokens, -1500);
  assert.equal(expired.savedTokens, 0);
  assert.equal(expired.wastedTokens, 1500);
  assert.equal(expired.savePercent, -15);

  const multi = computeBreakevenModel({ maxCount: 10 });
  const over = evaluateBreakevenPoint(multi, 7 * 235, 10000);
  assert.equal(over.zone, 'over-loss');
  assert.equal(over.costTokens, 10500);
  assert.equal(over.netSaveTokens, -1000);
  assert.equal(over.savedTokens, 0);
  assert.equal(over.wastedTokens, 1000);
  assert.equal(over.savePercent, -10);

  const none = evaluateBreakevenPoint(model, 500, 9999);
  assert.equal(none.netSaveTokens, 0);
  assert.equal(none.savedTokens, 0);
  assert.equal(none.wastedTokens, 0);
  assert.equal(none.savePercent, 0);
  assert.equal(none.maxUsefulTimeSec, 1710);

  const tooSmall = evaluateBreakevenPoint(model, 500, 1111);
  assert.equal(tooSmall.breakEvenCount, 0);
  assert.equal(tooSmall.maxUsefulTimeSec, 0);
  assert.equal(tooSmall.maxUsefulTimeMinutes, 0);

  const huge = evaluateBreakevenPoint(model, 500, 200000);
  assert.equal(huge.breakEvenCount, 17);
  assert.equal(huge.costTokens, 11000);
  assert.equal(huge.netSaveTokens, 179000);
  assert.equal(huge.savedTokens, 179000);
  assert.equal(huge.wastedTokens, 0);
  assert.equal(huge.savePercent, 89.5);
  assert.equal(huge.maxUsefulTimeSec, 17 * 235 + 300);
  assert.ok(Math.abs(huge.maxUsefulTimeMinutes - (17 * 235 + 300) / 60) < 1e-9);
});

test('分段布局连续覆盖默认模型并标记阶段与门槛', () => {
  const model = computeBreakevenModel();
  const layout = computeBreakevenLayout(model);
  assert.equal(layout.xMaxSec, 5400);
  assert.deepEqual(layout.segments.slice(0, 6), [
    { fromSec: 0, toSec: 235, phase: 'before-first', keepaliveCount: 0, minContextForBenefit: null },
    { fromSec: 235, toSec: 300, phase: 'early', keepaliveCount: 1, minContextForBenefit: null },
    { fromSec: 300, toSec: 470, phase: 'active', keepaliveCount: 1, minContextForBenefit: 1112 },
    { fromSec: 470, toSec: 535, phase: 'active', keepaliveCount: 1, minContextForBenefit: 1112 },
    { fromSec: 535, toSec: 705, phase: 'after-cap', keepaliveCount: 1, minContextForBenefit: null },
    { fromSec: 705, toSec: 940, phase: 'after-cap', keepaliveCount: 1, minContextForBenefit: null }
  ]);
  assert.equal(layout.segments.at(-1).toSec, 5400);
  assert.equal(layout.segments.at(-1).phase, 'after-cap');
});

test('多次续温上限下布局按次数标记建议最低上下文', () => {
  const model = computeBreakevenModel({ maxCount: 10 });
  const layout = computeBreakevenLayout(model);
  assert.equal(layout.xMaxSec, 5400);
  const segments = layout.segments;
  assert.equal(segments[0].fromSec, 0);
  assert.equal(segments.at(-1).toSec, layout.xMaxSec);
  const phaseRank = { 'before-first': 0, early: 1, active: 2, 'after-cap': 3 };
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    assert.ok(segment.toSec > segment.fromSec);
    if (index > 0) {
      assert.equal(segment.fromSec, segments[index - 1].toSec);
      assert.ok(phaseRank[segment.phase] >= phaseRank[segments[index - 1].phase]);
    }
    if (segment.phase === 'active') {
      assert.equal(segment.keepaliveCount, Math.min(10, Math.max(1, Math.floor(segment.fromSec / 235))));
      assert.equal(segment.minContextForBenefit, minimumContextForKeepaliveCount(segment.keepaliveCount));
    } else {
      assert.equal(segment.minContextForBenefit, null);
    }
  }
  const early = segments.find(segment => segment.phase === 'early');
  assert.deepEqual(early, { fromSec: 235, toSec: 300, phase: 'early', keepaliveCount: 1, minContextForBenefit: null });
  const active7 = segments.find(segment => segment.phase === 'active' && segment.keepaliveCount === 7);
  assert.ok(active7);
  assert.equal(active7.minContextForBenefit, 11667);
  const afterCap = segments.find(segment => segment.phase === 'after-cap');
  assert.ok(afterCap);
  assert.equal(afterCap.fromSec, 2650);
  assert.equal(afterCap.keepaliveCount, 10);
});

test('布局在多种参数组合下保持连续无空洞', () => {
  for (const params of [undefined, { ttlMinutes: 10, leadSec: 90 }, { ttlMinutes: 1, leadSec: 180 }, { maxCount: 10 }]) {
    const model = computeBreakevenModel(params);
    const layout = computeBreakevenLayout(model);
    assert.equal(layout.xMaxSec, model.xMaxSec);
    assert.ok(layout.segments.length > 0);
    assert.equal(layout.segments[0].fromSec, 0);
    assert.equal(layout.segments.at(-1).toSec, model.xMaxSec);
    for (let index = 0; index < layout.segments.length; index += 1) {
      const segment = layout.segments[index];
      assert.ok(segment.toSec > segment.fromSec);
      if (index > 0) assert.equal(segment.fromSec, layout.segments[index - 1].toSec);
    }
  }
  const oneMinute = computeBreakevenLayout(computeBreakevenModel({ ttlMinutes: 1, leadSec: 180 }));
  assert.deepEqual(oneMinute.segments.slice(0, 5), [
    { fromSec: 0, toSec: 25, phase: 'before-first', keepaliveCount: 0, minContextForBenefit: null },
    { fromSec: 25, toSec: 50, phase: 'early', keepaliveCount: 1, minContextForBenefit: null },
    { fromSec: 50, toSec: 60, phase: 'early', keepaliveCount: 1, minContextForBenefit: null },
    { fromSec: 60, toSec: 75, phase: 'active', keepaliveCount: 1, minContextForBenefit: 1112 },
    { fromSec: 75, toSec: 85, phase: 'active', keepaliveCount: 1, minContextForBenefit: 1112 }
  ]);
  assert.equal(oneMinute.segments[5].fromSec, 85);
  assert.equal(oneMinute.segments[5].phase, 'after-cap');
});

test('无续温次数或横轴无效时布局返回单个 inactive 段', () => {
  const model = computeBreakevenModel({ maxCount: 0 });
  const layout = computeBreakevenLayout(model);
  assert.equal(layout.xMaxSec, model.xMaxSec);
  assert.deepEqual(layout.segments, [
    { fromSec: 0, toSec: model.xMaxSec, phase: 'inactive', keepaliveCount: 0, minContextForBenefit: null }
  ]);
  const zero = computeBreakevenLayout({ maxCount: 2, intervalSec: 235, ttlSec: 300, capSec: 770, xMaxSec: 0 });
  assert.equal(zero.xMaxSec, 0);
  assert.deepEqual(zero.segments, [
    { fromSec: 0, toSec: 0, phase: 'inactive', keepaliveCount: 0, minContextForBenefit: null }
  ]);
});

test('分段坐标映射边界、往返与非法输入夹紧', () => {
  const ticks = [0, 5000, 10000, 30000, 100000, 256000, 512000];
  for (let index = 0; index < ticks.length; index += 1) {
    const fraction = index / (ticks.length - 1);
    assert.equal(mapContextToFraction(ticks[index]), fraction);
    assert.equal(mapFractionToContext(fraction), ticks[index]);
  }
  assert.ok(Math.abs(mapContextToFraction(2500) - (0.5 / 6)) < 1e-12);
  assert.ok(Math.abs(mapContextToFraction(7500) - (1.5 / 6)) < 1e-12);
  assert.ok(Math.abs(mapContextToFraction(20000) - (2.5 / 6)) < 1e-12);
  assert.ok(Math.abs(mapContextToFraction(65000) - (3.5 / 6)) < 1e-12);
  assert.ok(Math.abs(mapContextToFraction(178000) - (4.5 / 6)) < 1e-12);
  assert.ok(Math.abs(mapContextToFraction(384000) - (5.5 / 6)) < 1e-12);
  assert.ok(Math.abs(mapFractionToContext(0.5 / 6) - 2500) < 1e-6);
  assert.ok(Math.abs(mapFractionToContext(1.5 / 6) - 7500) < 1e-6);
  assert.ok(Math.abs(mapFractionToContext(2.5 / 6) - 20000) < 1e-6);
  assert.ok(Math.abs(mapFractionToContext(3.5 / 6) - 65000) < 1e-6);
  assert.ok(Math.abs(mapFractionToContext(4.5 / 6) - 178000) < 1e-6);
  assert.ok(Math.abs(mapFractionToContext(5.5 / 6) - 384000) < 1e-6);
  for (const context of [1, 2500, 4999, 12345, 29999, 77777, 99999, 150000, 255999, 360000, 511999]) {
    const roundTrip = mapFractionToContext(mapContextToFraction(context));
    assert.ok(Math.abs(roundTrip - context) < 1e-6, `${context} -> ${roundTrip}`);
  }
  assert.equal(mapContextToFraction(-1), 0);
  assert.equal(mapContextToFraction(0), 0);
  assert.equal(mapContextToFraction(512000), 1);
  assert.equal(mapContextToFraction(999999), 1);
  assert.equal(mapContextToFraction(Infinity), 1);
  assert.equal(mapContextToFraction(-Infinity), 0);
  assert.equal(mapContextToFraction(NaN), 0);
  assert.equal(mapContextToFraction(undefined), 0);
  assert.equal(mapFractionToContext(-0.5), 0);
  assert.equal(mapFractionToContext(0), 0);
  assert.equal(mapFractionToContext(1), 512000);
  assert.equal(mapFractionToContext(1.5), 512000);
  assert.equal(mapFractionToContext(Infinity), 512000);
  assert.equal(mapFractionToContext(-Infinity), 0);
  assert.equal(mapFractionToContext(NaN), 0);
  assert.equal(mapFractionToContext(undefined), 0);
  assert.equal(mapContextToFraction(50, [0, 100]), 0.5);
  assert.equal(mapFractionToContext(0.25, [0, 100]), 25);
  assert.equal(mapContextToFraction(50, [0, 0]), mapContextToFraction(50));
  assert.equal(mapFractionToContext(0.5, ['bad']), 30000);
});

test('非法模型输入回退默认值', () => {
  for (const ttlMinutes of [undefined, null, 0, -5, NaN, Infinity, 'bad']) {
    const model = computeBreakevenModel({ ttlMinutes, leadSec: 60 });
    assert.equal(model.ttlMinutes, 5, String(ttlMinutes));
    assert.equal(model.ttlSec, 300, String(ttlMinutes));
  }
  for (const leadSec of [undefined, null, 0, -1, NaN, Infinity, 'bad']) {
    const model = computeBreakevenModel({ leadSec });
    assert.equal(model.leadSec, 60, String(leadSec));
    assert.equal(model.effectiveTriggerLeadSec, 65, String(leadSec));
  }
  for (const maxCount of [undefined, NaN, Infinity, 'bad']) {
    assert.equal(computeBreakevenModel({ maxCount }).maxCount, 1, String(maxCount));
  }
  assert.equal(computeBreakevenModel({ maxCount: 3.9 }).maxCount, 3);
  assert.equal(computeBreakevenModel({ maxCount: -2 }).maxCount, 0);
  assert.equal(computeBreakevenModel({ maxCount: 150 }).maxCount, 99);
  assert.equal(computeBreakevenModel({ maxCount: null }).maxCount, 0);

  for (const minTokens of [undefined, NaN, Infinity, 'bad']) {
    assert.equal(computeBreakevenModel({ minTokens }).minTokens, 10000, String(minTokens));
  }
  assert.equal(computeBreakevenModel({ minTokens: 12345.9 }).minTokens, 12345);
  assert.equal(computeBreakevenModel({ minTokens: -5 }).minTokens, 0);
  assert.equal(computeBreakevenModel({ minTokens: 999999 }).minTokens, 512000);
  assert.equal(computeBreakevenModel({ minTokens: null }).minTokens, 0);

  const defaultFromNull = computeBreakevenModel(null);
  assert.equal(defaultFromNull.ttlMinutes, 5);
  assert.equal(defaultFromNull.leadSec, 60);
  assert.equal(defaultFromNull.maxCount, 1);
  assert.equal(defaultFromNull.minTokens, 10000);

  const custom = computeBreakevenModel({ deliveryCompSec: 15 });
  assert.equal(custom.deliveryCompSec, 15);
  assert.equal(custom.effectiveTriggerLeadSec, 75);
  assert.equal(custom.intervalSec, 225);
  assert.equal(custom.capSec, 525);

  const capped = computeBreakevenModel({ deliveryCompSec: 999 });
  assert.equal(capped.deliveryCompSec, MAX_DELIVERY_COMP_SEC);
  assert.equal(capped.effectiveTriggerLeadSec, 80);

  const badDelivery = computeBreakevenModel({ deliveryCompSec: 'bad' });
  assert.equal(badDelivery.deliveryCompSec, DEFAULT_DELIVERY_COMP_SEC);
  assert.equal(badDelivery.effectiveTriggerLeadSec, 65);
});
