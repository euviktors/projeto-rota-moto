/**
 * Pure fuel calculations & management module for Yamaha Fazer FZ15 2026.
 * Disclaimer: Values are estimates derived from registered tank levels and distance traveled,
 * NOT connected to the motorcycle's physical fuel sensor.
 */

export const FUEL_ALERT = Object.freeze({
  NORMAL: 'normal',
  WARNING: 'warning',
  CRITICAL: 'critical'
});

/**
 * Computes current fuel telemetry using the exact specification formulas:
 * - Combustível consumido = distância percorrida / consumo médio
 * - Combustível restante = combustível registrado - combustível consumido
 * - Autonomia = combustível restante * consumo médio
 * - Autonomia segura = max(0, combustível restante - reserva) * consumo conservador
 */
export function calculateFuelStatus({
  tankCapacityLiters = 11.9,
  reserveLiters = 3.0,
  consumptionAvgKmL = 35,
  consumptionConservativeKmL = 30,
  recordedFuelLiters = 11.9,
  distanceSinceLastRefuelKm = 0,
  distanceToNextStationKm = null
}) {
  const safeAvg = Math.max(1, Number(consumptionAvgKmL) || 35);
  const safeCons = Math.max(1, Number(consumptionConservativeKmL) || 30);
  const capacity = Math.max(1, Number(tankCapacityLiters) || 11.9);
  const reserve = Math.max(0, Number(reserveLiters) || 3.0);
  const initial = Math.min(capacity, Math.max(0, Number(recordedFuelLiters) || 0));
  const dist = Math.max(0, Number(distanceSinceLastRefuelKm) || 0);

  const fuelConsumedLiters = dist / safeAvg;
  const fuelRemainingLiters = Math.max(0, initial - fuelConsumedLiters);
  const tankPercent = Math.min(100, Math.max(0, (fuelRemainingLiters / capacity) * 100));
  const rangeKm = fuelRemainingLiters * safeAvg;
  const safeRangeKm = Math.max(0, fuelRemainingLiters - reserve) * safeCons;

  let alertLevel = FUEL_ALERT.NORMAL;
  let alertMessage = 'Autonomia suficiente para o trecho atual.';

  const insufficientToStation =
    distanceToNextStationKm != null &&
    Number.isFinite(distanceToNextStationKm) &&
    safeRangeKm < distanceToNextStationKm;

  if (tankPercent < 25 || insufficientToStation) {
    alertLevel = FUEL_ALERT.CRITICAL;
    alertMessage = insufficientToStation
      ? `Crítico: autonomia segura (${safeRangeKm.toFixed(0)} km a ${safeCons} km/L) menor que a distância até o próximo posto (${distanceToNextStationKm.toFixed(1)} km).`
      : `Crítico: combustível estimado abaixo de 25% (${fuelRemainingLiters.toFixed(2)} L). Abasteça o quanto antes.`;
  } else if (tankPercent < 40) {
    alertLevel = FUEL_ALERT.WARNING;
    alertMessage = `Atenção: combustível estimado abaixo de 40% (${fuelRemainingLiters.toFixed(2)} L). Planeje o próximo abastecimento.`;
  }

  return {
    tankCapacityLiters: capacity,
    reserveLiters: reserve,
    consumptionAvgKmL: safeAvg,
    consumptionConservativeKmL: safeCons,
    recordedFuelLiters: initial,
    distanceSinceLastRefuelKm: dist,
    fuelConsumedLiters,
    fuelRemainingLiters,
    tankPercent,
    rangeKm,
    safeRangeKm,
    alertLevel,
    alertMessage,
    inReserve: fuelRemainingLiters <= reserve
  };
}

/**
 * Compares 30, 35, and 40 km/L scenarios for a given total trip distance and fuel price.
 */
export function compareConsumptionScenarios({
  totalDistanceKm,
  tankCapacityLiters = 11.9,
  reserveLiters = 3.0,
  fuelPricePerLiter = 7.0,
  rates = [30, 35, 40]
}) {
  return rates.map((kmPerL) => {
    const litersNeeded = totalDistanceKm / kmPerL;
    const totalCost = litersNeeded * fuelPricePerLiter;
    const fullTankRangeKm = tankCapacityLiters * kmPerL;
    const usableRangeBeforeReserveKm = Math.max(0, tankCapacityLiters - reserveLiters) * kmPerL;
    const minStopsRecommended = Math.max(1, Math.ceil(totalDistanceKm / 180) - 1);

    return {
      kmPerL,
      label:
        kmPerL <= 30
          ? 'Conservador (segurança)'
          : kmPerL <= 35
            ? 'Médio esperado'
            : 'Econômico',
      litersNeeded,
      totalCost,
      fullTankRangeKm,
      usableRangeBeforeReserveKm,
      minStopsRecommended
    };
  });
}

/**
 * Calculates totals from a refuel entry and returns normalized record.
 */
export function buildRefuelRecord({
  litersAdded,
  pricePerLiter,
  totalCost,
  odometerKm,
  fullTank,
  stationName,
  timestamp,
  tankCapacityLiters,
  currentEstimatedFuelLiters
}) {
  const liters = Math.max(0, Number(litersAdded) || 0);
  const unitPrice = Math.max(0, Number(pricePerLiter) || 0);
  const computedTotal =
    totalCost != null && Number(totalCost) > 0 ? Number(totalCost) : liters * unitPrice;

  const newTankLevel = fullTank
    ? tankCapacityLiters
    : Math.min(tankCapacityLiters, Math.max(0, currentEstimatedFuelLiters) + liters);

  return {
    id: `refuel-${Date.now()}`,
    litersAdded: liters,
    pricePerLiter: unitPrice,
    totalCost: computedTotal,
    odometerKm: odometerKm != null && odometerKm !== '' ? Number(odometerKm) : null,
    fullTank: Boolean(fullTank),
    stationName: (stationName || 'Posto não especificado').trim(),
    timestamp: timestamp || new Date().toISOString(),
    resultingFuelLiters: newTankLevel
  };
}

export function summarizeRefuels(refuels = []) {
  return refuels.reduce(
    (acc, item) => {
      acc.count += 1;
      acc.totalLiters += Number(item.litersAdded) || 0;
      acc.totalSpent += Number(item.totalCost) || 0;
      return acc;
    },
    { count: 0, totalLiters: 0, totalSpent: 0 }
  );
}
