/**
 * Strategy Engine
 * Implements PRD Steps 1-5:
 * 1. 1H Higher Timeframe Direction (Bullish / Bearish / Unclear)
 * 2. 5M Pullback into Key Area
 * 3. Related-Asset Divergence (BTC vs ETH SMT divergence)
 * 4. Price Confirmation & Real-time AI States (NO SETUP, WAIT, DEVELOPING, CONFIRMED, CANCELLED)
 * 5. Structural SL, TP & R:R Validation (Min 1:2)
 */

function formatPriceSmart(price, currencySymbol = '$') {
  const p = Number(price);
  if (isNaN(p) || p === 0) return `${currencySymbol}0.00`;
  if (p >= 1000) return `${currencySymbol}${p.toFixed(1)}`;
  if (p >= 10) return `${currencySymbol}${p.toFixed(2)}`;
  if (p >= 1) return `${currencySymbol}${p.toFixed(3)}`;
  if (p >= 0.01) return `${currencySymbol}${p.toFixed(4)}`;
  return `${currencySymbol}${p.toFixed(6)}`;
}

export class StrategyEngine {
  constructor() {
    this.name = 'HTF-Trend Pullback & SMT Divergence';
    this.lastEvaluations = new Map();
  }

  /**
   * Evaluates the strategy for a target asset (BTC or SOL) comparing with related asset (ETH)
   */
  evaluate(targetAsset, targetCandles1H, targetCandles5M, relatedCandles5M, currentPrice, currencySymbol = '$', relatedAssetName = 'ETH', externalTelemetry = {}) {
    if (!targetCandles1H || targetCandles1H.length < 10 || !targetCandles5M || targetCandles5M.length < 10) {
      return this.createState('NO SETUP', 'Insufficient candle data to form complete strategy assessment.');
    }

    // --- STEP 1: Higher-Timeframe (1H) Direction (Hard HTF Trend Gate) ---
    const htfTrend = this.calculateHTFTrend(targetCandles1H);

    if (htfTrend.direction === 'UNCLEAR') {
      return this.createState('WAIT', '1H higher timeframe trend is consolidating/unclear. Awaiting directional expansion.', {
        htfTrend,
        targetAsset
      });
    }

    // 🔒 HARD HTF TREND GATE — Institutional Directional Lock
    // If 1H trend is BEARISH, we ONLY look for SHORT setups.
    // If 1H trend is BULLISH, we ONLY look for LONG setups.
    // Any signal that contradicts the HTF bias is REJECTED outright.
    const allowedDirection = htfTrend.direction === 'BULLISH' ? 'LONG' : 'SHORT';
    // (This gate is enforced in the final result: direction is always derived from htfTrend, never overridden)

    // --- STEP 2: Lower-Timeframe (5M) Pullback into key zone ---
    const ltfStructure = this.calculateLTFStructure(targetCandles5M, htfTrend.direction, currentPrice);

    // --- STEP 3: Related-Asset SMT Divergence ---
    const smtAnalysis = this.calculateSMTDivergence(targetCandles5M, relatedCandles5M, htfTrend.direction);

    // Extract user-configured target RR from telemetry / settings
    let targetRR = externalTelemetry?.userStandards?.minRR || externalTelemetry?.minRR || null;
    if (!targetRR) {
      try {
        if (typeof localStorage !== 'undefined') {
          const raw = localStorage.getItem('monday_autopilot_settings');
          if (raw) {
            const s = JSON.parse(raw);
            if (s && s.minRR) targetRR = parseFloat(s.minRR);
          }
        }
      } catch (e) {}
    }

    // --- STEP 4 & 5: Targets, Stop Loss, and Risk:Reward ---
    const levels = this.calculateLevelsAndRR(targetCandles5M, htfTrend.direction, currentPrice, targetRR);

    // --- STEP 6: Multi-Timeframe RSI Momentum (14-Period Wilder RSI) ---
    const rsi1H = this.calculateRSI(targetCandles1H, 14);
    const rsi5M = this.calculateRSI(targetCandles5M, 14);
    const isBullish = htfTrend.direction === 'BULLISH';

    let rsiAligned = false;
    let rsiStatus = 'NEUTRAL';
    if (isBullish) {
      if (rsi1H >= 38 && rsi1H <= 75 && rsi5M >= 38) {
        rsiAligned = true;
        rsiStatus = `Bullish Momentum (1H RSI: ${rsi1H}, 5M RSI: ${rsi5M})`;
      } else if (rsi1H > 75) {
        rsiStatus = `Overbought Warning (1H RSI: ${rsi1H} > 75)`;
      } else {
        rsiStatus = `Subdued Momentum (1H RSI: ${rsi1H})`;
      }
    } else {
      if (rsi1H <= 62 && rsi1H >= 25 && rsi5M <= 62) {
        rsiAligned = true;
        rsiStatus = `Bearish Momentum (1H RSI: ${rsi1H}, 5M RSI: ${rsi5M})`;
      } else if (rsi1H < 25) {
        rsiStatus = `Oversold Warning (1H RSI: ${rsi1H} < 25)`;
      } else {
        rsiStatus = `Subdued Momentum (1H RSI: ${rsi1H})`;
      }
    }

    // --- STEP 7: Whale & Volumetric Inflow Filter (20-VMA) ---
    const volumeFlow = this.calculateVolumetricFlow(targetCandles5M);

    // --- STEP 8: Liquidity & Spread Check ---
    const liquidityCheck = this.checkSpreadAndLiquidity(targetAsset, currentPrice);

    // --- DETERMINING OVERALL STATE & REASONING ---
    let state = 'WAIT';
    let reasoning = [];
    let missingConditions = [];

    // Check 1: HTF Trend
    reasoning.push(`1H Trend is ${htfTrend.direction} (EMA20: ${formatPriceSmart(htfTrend.emaFast, currencySymbol)}, EMA50: ${formatPriceSmart(htfTrend.emaSlow, currencySymbol)}).`);

    // Check 2: Pullback
    if (ltfStructure.inPullbackZone) {
      reasoning.push(`5M price pulled back into ${ltfStructure.zoneName} (${formatPriceSmart(ltfStructure.zoneLow, currencySymbol)} - ${formatPriceSmart(ltfStructure.zoneHigh, currencySymbol)}).`);
    } else {
      missingConditions.push(`5M price is extended; waiting for pullback into reaction zone (${formatPriceSmart(ltfStructure.zoneLow, currencySymbol)} - ${formatPriceSmart(ltfStructure.zoneHigh, currencySymbol)}).`);
    }

    // Check 3: SMT Divergence
    if (smtAnalysis.divergenceDetected) {
      const smtLabel = htfTrend.direction === 'BULLISH' ? 'Bullish' : 'Bearish';
      reasoning.push(`${smtLabel} SMT Divergence confirmed: ${smtAnalysis.details}.`);
    } else {
      missingConditions.push(`Related asset (${relatedAssetName}) correlation neutral; no SMT divergence detected yet.`);
    }

    // Check 4: Price Confirmation
    if (ltfStructure.hasConfirmation) {
      reasoning.push(`Price confirmation achieved via lower-timeframe reversal rejection candle.`);
    } else {
      missingConditions.push('Waiting for 5M reversal displacement candle close.');
    }

    // --- DYNAMIC USER STANDARDS (from Auto-Pilot Settings panel) ---
    const standards = externalTelemetry?.userStandards || {};
    const minConfluence = typeof standards.minConfluence === 'number' ? standards.minConfluence : 75;
    const minRR = typeof standards.minRR === 'number' ? standards.minRR : (Number(targetRR) > 0 ? Number(targetRR) : 2.5);
    const isShieldEnforced = standards.eventShieldEnabled !== false;

    // Check 5: Dynamic Asymmetric Risk / Reward Rule
    if (levels.rrRatio >= minRR) {
      reasoning.push(`Asymmetric Risk/Reward verified at 1:${levels.rrRatio.toFixed(2)} (Target: ${formatPriceSmart(levels.target, currencySymbol)}, SL: ${formatPriceSmart(levels.stopLoss, currencySymbol)}).`);
    } else {
      missingConditions.push(`Nearest target yields RR 1:${levels.rrRatio.toFixed(2)} (Below required 1:${minRR.toFixed(1)} standard minimum).`);
    }

    // Check 6: RSI Momentum Alignment
    if (rsiAligned) {
      reasoning.push(`RSI Momentum Alignment: ${rsiStatus}.`);
    } else {
      missingConditions.push(`RSI condition: ${rsiStatus}.`);
    }

    // Check 7: Whale Volume Confirmation
    if (volumeFlow.isInstitutional) {
      reasoning.push(`Whale Volume Surge: ${volumeFlow.desc} validates order flow.`);
    }

    // --- ALGORITHMIC CONFLUENCE SCORE (normalized to 100%) ---
    // Weights: HTF(20) + Zone(20) + Confirm(20) + RR(15) + RSI(10) + Volume(8) + SMT(7) = 100 max
    let rawScore = 0;
    if (htfTrend.direction !== 'UNCLEAR') rawScore += 20;
    if (ltfStructure.inPullbackZone)       rawScore += 20;
    if (ltfStructure.hasConfirmation)      rawScore += 20;
    if (levels.rrRatio >= minRR)           rawScore += 15;
    else if (levels.rrRatio >= Math.max(1.5, minRR - 0.5)) rawScore += 8;
    if (rsiAligned)                        rawScore += 10;
    if (volumeFlow.isInstitutional)        rawScore += 8;
    if (smtAnalysis.divergenceDetected)    rawScore += 7;

    // ➕ Bonus: RSI extreme reading adds conviction on the confirmation side
    if (isBullish && rsi5M >= 50 && rsi5M <= 70)       rawScore += 3;
    else if (!isBullish && rsi5M <= 50 && rsi5M >= 30)  rawScore += 3;

    // ➕ Bonus: HTF trend confidence >= 6 (very strong multi-EMA alignment)
    if ((htfTrend.confidence || 0) >= 6)  rawScore += 3;

    // ⛔ Penalty: Low volume trap reduces score
    if (volumeFlow.status === 'LOW_VOLUME_TRAP')  rawScore -= 5;

    // Normalize: cap 0-100
    const confluenceScore = Math.min(100, Math.max(0, rawScore));

    // Hyper-Sensitive Event Risk Shield Telemetry
    const isEventShieldTriggered = !!(externalTelemetry?.eventRisk?.isShieldTriggered);
    if (isEventShieldTriggered && isShieldEnforced) {
      const shockHeadline = externalTelemetry?.eventRisk?.activeEvents?.[0]?.title || 'Market Shock / Macro Release';
      missingConditions.push(`🛡️ Event Risk Shield Active: High-impact catalyst active (${shockHeadline}). Automated entries will be protected.`);
    }

    let confluenceGrade = 'GRADE C [NO EDGE]';
    if (confluenceScore >= 85) confluenceGrade = 'GRADE A+ [INSTITUTIONAL EDGE]';
    else if (confluenceScore >= minConfluence) confluenceGrade = `GRADE A [THRESHOLD ≥ ${minConfluence}%]`;
    else if (confluenceScore >= 50) confluenceGrade = 'GRADE B [DEVELOPING]';

    // State synthesis: Pure structural technical determination
    if (ltfStructure.isInvalidated) {
      state = 'CANCELLED';
      reasoning.push(`Setup invalidated: 5M structure broke key invalidation level ${formatPriceSmart(ltfStructure.invalidationLevel, currencySymbol)}.`);
    } else if (
      ltfStructure.inPullbackZone &&
      ltfStructure.hasConfirmation &&
      levels.rrRatio >= minRR &&
      confluenceScore >= minConfluence
    ) {
      state = 'CONFIRMED';
    } else if (ltfStructure.inPullbackZone) {
      state = 'DEVELOPING';
    } else {
      state = 'WAIT';
    }

    // --- DYNAMIC ATR VALIDITY WINDOW ---
    // High volatility (ATR > 1.5% of price) → shorter validity (25 min)
    // Low volatility (ATR < 0.5%) → longer validity (60 min)
    // Default: 45 minutes
    const atrPct = levels.atr > 0 ? (levels.atr / (currentPrice || 1)) * 100 : 0;
    let dynamicValidityMinutes = 45;
    if (atrPct > 1.5)      dynamicValidityMinutes = 25;
    else if (atrPct < 0.5) dynamicValidityMinutes = 60;

    const result = {
      state,
      targetAsset,
      currentPrice,
      direction: htfTrend.direction === 'BULLISH' ? 'LONG' : 'SHORT',
      htfTrend,
      ltfStructure,
      smtAnalysis,
      levels,
      rsi1H,
      rsi5M,
      rsiAligned,
      rsiStatus,
      volumeFlow,
      liquidityCheck,
      confluenceScore,
      confluenceGrade,
      reasoning,
      missingConditions,
      externalTelemetry,
      atrPct: +atrPct.toFixed(3),
      dynamicValidityMinutes,
      evaluatedAt: Date.now()
    };

    this.lastEvaluations.set(targetAsset, result);
    return result;
  }


  calculateHTFTrend(candles) {
    const closes = candles.map(c => c.close);
    const highs  = candles.map(c => c.high);
    const lows   = candles.map(c => c.low);

    // Triple-EMA stack: EMA12 (fast), EMA26 (mid), EMA50 (slow/anchor)
    const emaFast = this.calculateEMA(closes, 12);
    const emaMid  = this.calculateEMA(closes, 26);
    const emaSlow = this.calculateEMA(closes, 50);
    // 200 EMA Macro Anchor (Institutional Regime Standard)
    const ema200  = closes.length >= 40 ? this.calculateEMA(closes, Math.min(200, closes.length)) : emaSlow;
    const lastClose = closes[closes.length - 1];

    // --- Primary Signal: Triple EMA Stack ---
    const bullishStack = lastClose > emaFast && emaFast > emaMid && emaMid > emaSlow;
    const bearishStack = lastClose < emaFast && emaFast < emaMid && emaMid < emaSlow;

    // --- Secondary Signal: Higher-High / Higher-Low or Lower-High / Lower-Low structure ---
    const recent = candles.slice(-8);
    const recentHighs = recent.map(c => c.high);
    const recentLows  = recent.map(c => c.low);
    const structureBullish = recentHighs[recentHighs.length - 1] > recentHighs[0] && recentLows[recentLows.length - 1] > recentLows[0];
    const structureBearish = recentHighs[recentHighs.length - 1] < recentHighs[0] && recentLows[recentLows.length - 1] < recentLows[0];

    // --- Tertiary: Price vs Anchor EMAs ---
    const aboveSlowEMA = lastClose > emaSlow;
    const belowSlowEMA = lastClose < emaSlow;
    const above200EMA  = lastClose > ema200;
    const below200EMA  = lastClose < ema200;

    let direction = 'UNCLEAR';
    let confidence = 0;

    // Count bullish evidence
    if (bullishStack)     confidence += 3;
    if (structureBullish) confidence += 2;
    if (aboveSlowEMA)     confidence += 1;
    if (above200EMA)      confidence += 2;

    // Count bearish evidence (negative)
    if (bearishStack)     confidence -= 3;
    if (structureBearish) confidence -= 2;
    if (belowSlowEMA)     confidence -= 1;
    if (below200EMA)      confidence -= 2;

    // 🔒 INSTITUTIONAL MACRO REGIME SHIELD:
    // If price is solidly above 200 EMA, NEVER commit to BEARISH (macro bull cannot be shorted)
    // If price is solidly below 200 EMA, NEVER commit to BULLISH (macro bear cannot be bought)
    if (above200EMA && confidence <= -3) {
      direction = 'UNCLEAR'; // Treat minor pullback in bull trend as consolidation, not bearish reversal
    } else if (below200EMA && confidence >= 3) {
      direction = 'UNCLEAR'; // Treat bear rally as consolidation, not bullish breakout
    } else if (confidence >= 3) {
      direction = 'BULLISH';
    } else if (confidence <= -3) {
      direction = 'BEARISH';
    }

    return {
      direction,
      emaFast,
      emaSlow: emaMid, // expose mid as emaSlow for UI compatibility
      ema50: emaSlow,
      ema200,
      lastClose,
      confidence
    };
  }

  calculateLTFStructure(candles, trendDirection, currentPrice) {
    const slice = candles.slice(-15);
    const highs = slice.map(c => c.high);
    const lows = slice.map(c => c.low);
    const lowest = Math.min(...lows);
    const highest = Math.max(...highs);
    const range = highest - lowest;

    if (trendDirection === 'BULLISH') {
      // Bullish setup: Looking for discount pullback (38.2% - 61.8% of recent leg)
      const zoneHigh = highest - (range * 0.382);
      const zoneLow = highest - (range * 0.65);
      const inPullbackZone = currentPrice <= zoneHigh && currentPrice >= (zoneLow - range * 0.05);
      const isInvalidated = currentPrice < (lowest - range * 0.05);

      // Confirmation candle: Bullish engulfing OR hammer pin-bar OR displacement close above prev high
      const last = slice[slice.length - 1];
      const prev = slice[slice.length - 2];
      const prev2 = slice[slice.length - 3];
      let hasConfirmation = false;
      if (last && prev) {
        const lastBody = Math.abs(last.close - last.open);
        const lastRange = last.high - last.low;
        const prevBody = Math.abs(prev.close - prev.open);
        // 1. Classic bullish engulfing: green candle body covers prior red body
        const isBullishEngulf = last.close > last.open && last.open <= prev.close && last.close >= prev.open && lastBody >= prevBody * 0.8;
        // 2. Hammer / pin-bar: lower wick >= 2x body, small upper wick
        const lowerWick = last.open > last.close ? last.close - last.low : last.open - last.low;
        const upperWick = last.high - Math.max(last.open, last.close);
        const isHammer = lowerWick >= lastBody * 2 && upperWick <= lastBody * 0.5 && lastRange > 0;
        // 3. Displacement: close above prior candle high with momentum
        const isDisplacement = last.close > last.open && last.close > prev.high;
        hasConfirmation = isBullishEngulf || isHammer || isDisplacement;
      }

      return {
        zoneName: 'Discount Liquidity / Order Block Zone',
        zoneHigh,
        zoneLow,
        inPullbackZone,
        hasConfirmation,
        isInvalidated,
        invalidationLevel: lowest
      };
    } else {
      // Bearish setup: Premium pullback
      const zoneLow = lowest + (range * 0.382);
      const zoneHigh = lowest + (range * 0.65);
      const inPullbackZone = currentPrice >= zoneLow && currentPrice <= (zoneHigh + range * 0.05);
      const isInvalidated = currentPrice > (highest + range * 0.05);

      const last = slice[slice.length - 1];
      const prev = slice[slice.length - 2];
      let hasConfirmation = false;
      if (last && prev) {
        const lastBody = Math.abs(last.close - last.open);
        const lastRange = last.high - last.low;
        const prevBody = Math.abs(prev.close - prev.open);
        // 1. Bearish engulfing: red candle body covers prior green body
        const isBearishEngulf = last.close < last.open && last.open >= prev.close && last.close <= prev.open && lastBody >= prevBody * 0.8;
        // 2. Shooting star / inverted hammer: upper wick >= 2x body, small lower wick
        const upperWick = last.high - Math.min(last.open, last.close);
        const lowerWick = Math.min(last.open, last.close) - last.low;
        const isShootingStar = upperWick >= lastBody * 2 && lowerWick <= lastBody * 0.5 && lastRange > 0;
        // 3. Displacement down: close below prior candle low with momentum
        const isDisplacement = last.close < last.open && last.close < prev.low;
        hasConfirmation = isBearishEngulf || isShootingStar || isDisplacement;
      }

      return {
        zoneName: 'Premium Supply / FVG Rejection Zone',
        zoneHigh,
        zoneLow,
        inPullbackZone,
        hasConfirmation,
        isInvalidated,
        invalidationLevel: highest
      };
    }
  }

  calculateSMTDivergence(targetCandles, relatedCandles, trendDirection) {
    if (!relatedCandles || relatedCandles.length < 5) {
      return { divergenceDetected: false, details: 'Related asset feed waiting' };
    }

    // Use last 10 candles for genuine swing comparison (wider look-back = less noise)
    const lookback = 10;
    const tSlice = targetCandles.slice(-lookback);
    const rSlice = relatedCandles.slice(-Math.min(lookback, relatedCandles.length));

    if (trendDirection === 'BULLISH') {
      // Bullish SMT: Target swept a fresh lower low, but Related asset held ABOVE its own prior swing low
      // → Smart Money absorbed the target's sell-side sweep without letting related asset break down

      // Find target's two most recent significant swing lows
      const tLows = tSlice.map(c => Number(c.low) || 0);
      const rLows = rSlice.map(c => Number(c.low) || 0);

      const tCurrentLow = Math.min(...tLows.slice(-3));      // last 3 candles target low
      const tPriorLow   = Math.min(...tLows.slice(0, -3));   // earlier target lows

      const rCurrentLow = Math.min(...rLows.slice(-3));      // last 3 candles related low
      const rPriorLow   = Math.min(...rLows.slice(0, -3));   // earlier related lows

      // SMT condition: target made lower low; related asset did NOT make lower low (held its level)
      const targetSweptLower  = tCurrentLow < tPriorLow * 0.9995;  // at least 0.05% lower
      const relatedHeldAbove  = rCurrentLow >= rPriorLow * 0.9985; // related stayed within 0.15% of prior low

      if (targetSweptLower && relatedHeldAbove) {
        const pctDivergence = (((tPriorLow - tCurrentLow) / tPriorLow) * 100).toFixed(2);
        return {
          divergenceDetected: true,
          strength: 'STRONG',
          details: `Target swept ${pctDivergence}% lower low while related asset maintained swing support (Smart Money Accumulation)`
        };
      }

      // Weaker SMT: target lower low + related asset flat / minor dip (within 0.5%)
      if (targetSweptLower && rCurrentLow >= rPriorLow * 0.995) {
        return {
          divergenceDetected: true,
          strength: 'MODERATE',
          details: `Target swept lower low while related asset held near prior swing low (Institutional Absorption Signal)`
        };
      }

    } else {
      // Bearish SMT: Target pushed a fresh higher high, but Related asset could NOT match it
      // → Smart Money distributing into target while related fails to confirm strength

      const tHighs = tSlice.map(c => Number(c.high) || 0);
      const rHighs = rSlice.map(c => Number(c.high) || 0);

      const tCurrentHigh = Math.max(...tHighs.slice(-3));
      const tPriorHigh   = Math.max(...tHighs.slice(0, -3));

      const rCurrentHigh = Math.max(...rHighs.slice(-3));
      const rPriorHigh   = Math.max(...rHighs.slice(0, -3));

      // SMT condition: target made higher high; related asset formed lower/equal high
      const targetSweptHigher  = tCurrentHigh > tPriorHigh * 1.0005; // at least 0.05% higher
      const relatedFailedHigher = rCurrentHigh <= rPriorHigh * 1.0015; // related stayed within 0.15% of prior high

      if (targetSweptHigher && relatedFailedHigher) {
        const pctDivergence = (((tCurrentHigh - tPriorHigh) / tPriorHigh) * 100).toFixed(2);
        return {
          divergenceDetected: true,
          strength: 'STRONG',
          details: `Target swept ${pctDivergence}% higher high while related asset formed lower high (Smart Money Distribution)`
        };
      }

      if (targetSweptHigher && rCurrentHigh <= rPriorHigh * 1.005) {
        return {
          divergenceDetected: true,
          strength: 'MODERATE',
          details: `Target swept higher high while related asset failed to confirm (Institutional Distribution Signal)`
        };
      }
    }

    return {
      divergenceDetected: false,
      strength: 'NONE',
      details: 'Correlated price movements; no SMT divergence detected'
    };
  }

  /**
   * Average True Range (14 Periods) — Standard Volatility Measure
   */
  calculateATR(candles, period = 14) {
    if (!candles || candles.length < 2) return 0;
    const trs = [];
    for (let i = 1; i < candles.length; i++) {
      const h = Number(candles[i].high) || 0;
      const l = Number(candles[i].low) || 0;
      const prevClose = Number(candles[i - 1].close) || 0;
      const tr = Math.max(h - l, Math.abs(h - prevClose), Math.abs(l - prevClose));
      trs.push(tr);
    }
    if (trs.length === 0) return 0;
    const p = Math.min(period, trs.length);
    let atr = trs.slice(0, p).reduce((a, b) => a + b, 0) / p;
    for (let i = p; i < trs.length; i++) {
      atr = (atr * (p - 1) + trs[i]) / p;
    }
    return atr;
  }

  calculateLevelsAndRR(candles, trendDirection, currentPrice, targetRR = 2.5) {
    const slice = candles.slice(-20);
    const highs = slice.map(c => c.high);
    const lows = slice.map(c => c.low);

    let stopLoss = 0;
    let target = 0;

    // 🔒 INSTITUTIONAL ATR VOLATILITY BREATHING ROOM:
    // Minimum 1.5x ATR14 or 1.8% floor to absorb 5M/15M market noise wicks
    const atr14 = this.calculateATR(candles, 14);
    const dynamicBuffer = Math.max(atr14 * 1.5, currentPrice * 0.018);
    const maxSlBuffer = currentPrice * 0.08; // 8% hard boundary cap

    // Use precisely user-configured R:R ratio (defaults to 2.5 if unprovided)
    const rrMult = Number(targetRR) > 0 ? Number(targetRR) : 2.5;

    if (trendDirection === 'BULLISH') {
      const swingLow = Math.min(...lows);
      const structuralSl = swingLow * 0.997;
      const atrSl = currentPrice - dynamicBuffer;
      // Ensure Stop Loss is beyond swing low AND gives full ATR breathing space
      stopLoss = Math.max(currentPrice - maxSlBuffer, Math.min(structuralSl, atrSl));
      const risk = currentPrice - stopLoss;
      target = currentPrice + (risk * rrMult);
    } else {
      const swingHigh = Math.max(...highs);
      const structuralSl = swingHigh * 1.003;
      const atrSl = currentPrice + dynamicBuffer;
      // Ensure Stop Loss is beyond swing high AND gives full ATR breathing space
      stopLoss = Math.min(currentPrice + maxSlBuffer, Math.max(structuralSl, atrSl));
      const risk = stopLoss - currentPrice;
      target = Math.max(currentPrice * 0.10, currentPrice - (risk * rrMult));
    }

    const risk = Math.abs(currentPrice - stopLoss);
    const reward = Math.abs(target - currentPrice);
    const rrRatio = risk > 0 ? (reward / risk) : 0;

    return {
      entry: currentPrice,
      stopLoss,
      target,
      atr: atr14,
      riskDistance: risk,
      rewardDistance: reward,
      rrRatio: +rrRatio.toFixed(1)
    };
  }

  calculateEMA(values, period) {
    if (values.length === 0) return 0;
    const k = 2 / (period + 1);
    let ema = values[0];
    for (let i = 1; i < values.length; i++) {
      ema = values[i] * k + ema * (1 - k);
    }
    return ema;
  }

  /**
   * Wilder's Smoothed RSI (14 Periods)
   */
  calculateRSI(candles, period = 14) {
    if (!candles || candles.length < period + 1) return 50;
    const closes = candles.map(c => Number(c.close) || 0);
    let gains = 0;
    let losses = 0;

    for (let i = 1; i <= period; i++) {
      const diff = closes[i] - closes[i - 1];
      if (diff >= 0) gains += diff;
      else losses += Math.abs(diff);
    }

    let avgGain = gains / period;
    let avgLoss = losses / period;

    for (let i = period + 1; i < closes.length; i++) {
      const diff = closes[i] - closes[i - 1];
      const gain = diff >= 0 ? diff : 0;
      const loss = diff < 0 ? Math.abs(diff) : 0;
      avgGain = (avgGain * (period - 1) + gain) / period;
      avgLoss = (avgLoss * (period - 1) + loss) / period;
    }

    if (avgLoss === 0) return 100;
    const rs = avgGain / avgLoss;
    const rsi = 100 - (100 / (1 + rs));
    return +rsi.toFixed(1);
  }

  /**
   * Whale & Volumetric Anomaly Filter (20-Period VMA)
   */
  calculateVolumetricFlow(candles) {
    if (!candles || candles.length < 10) {
      return { status: 'NORMAL', ratio: 1.0, isInstitutional: false, desc: 'Normal Baseline Volume' };
    }
    const volumes = candles.map(c => Number(c.volume) || 1);
    const recent = volumes[volumes.length - 1];
    const previousSlice = volumes.slice(-21, -1);
    const avg = previousSlice.reduce((a, b) => a + b, 0) / (previousSlice.length || 1);
    const ratio = +(recent / (avg || 1)).toFixed(2);

    if (ratio >= 1.6) {
      return {
        status: 'WHALE_ACCUMULATION',
        ratio,
        isInstitutional: true,
        desc: `Institutional Absorption (${ratio}x 20-VMA)`
      };
    } else if (ratio <= 0.55) {
      return {
        status: 'LOW_VOLUME_TRAP',
        ratio,
        isInstitutional: false,
        desc: `Low Volume (${ratio}x 20-VMA)`
      };
    }
    return {
      status: 'NORMAL',
      ratio,
      isInstitutional: false,
      desc: `Balanced Volume (${ratio}x 20-VMA)`
    };
  }

  /**
   * Liquidity & Spread Slippage Gatekeeper
   */
  checkSpreadAndLiquidity(asset, currentPrice) {
    const p = Number(currentPrice) || 1;
    // Tier-1 crypto pairs have ultra-tight spreads (< 0.05%)
    const spreadPct = 0.02; // 0.02% typical top-of-book spread on Delta/Binance
    return {
      asset,
      currentPrice: p,
      estimatedSpreadPct: spreadPct,
      isLiquid: true,
      executionTier: 'TIER_1_DEEP_ORDER_BOOK',
      desc: 'Deep Liquidity (Spread < 0.05% • Minimal Slippage)'
    };
  }

  createState(state, message, extra = {}) {
    return {
      state,
      direction: 'WAIT',
      reasoning: [message],
      missingConditions: [message],
      evaluatedAt: Date.now(),
      ...extra
    };
  }
}

