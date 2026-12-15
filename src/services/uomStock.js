function inferUomMeta(unit, size, weight) {
  const rawUnit = String(unit || '').trim();
  const u = rawUnit.toUpperCase();
  const s = String(size || '').trim().toUpperCase();
  const w = Number(weight);

  const parsePackCount = (text) => {
    const m = String(text || '').toUpperCase().match(/(\d+(?:\.\d+)?)\s*(?:PC|PCS|PIECE|PIECES|UNIT|UNITS)\b/);
    return m ? parseFloat(m[1]) : null;
  };

  const parseWeightGrams = (text) => {
    if (!text) return null;
    const upper = String(text).toUpperCase();
    const kgMatch = upper.match(/(\d+(?:\.\d+)?)\s*(?:KG|KGS|KILO|KILOGRAM|KILOGRAMS)\b/);
    if (kgMatch) return parseFloat(kgMatch[1]) * 1000;
    const gmMatch = upper.match(/(\d+(?:\.\d+)?)\s*(?:GM|GMS|G|GRAM|GRAMS)\b/);
    if (gmMatch) return parseFloat(gmMatch[1]);
    return null;
  };

  const parseVolumeMl = (text) => {
    if (!text) return null;
    const upper = String(text).toUpperCase();
    const lMatch = upper.match(/(\d+(?:\.\d+)?)\s*(?:L|LTR|LTRS|LITRE|LITRES|LITER|LITERS)\b/);
    if (lMatch) return parseFloat(lMatch[1]) * 1000;
    const mlMatch = upper.match(/(\d+(?:\.\d+)?)\s*(?:ML)\b/);
    if (mlMatch) return parseFloat(mlMatch[1]);
    return null;
  };

  if (!u) return { baseUnit: 'PCS', conversionFactor: 1 };
  if (['DOZEN', 'DOZ', 'DZ', '1 DOZEN', '1DOZEN'].includes(u)) return { baseUnit: 'PCS', conversionFactor: 12 };
  const dozMatch = u.match(/^(\d+(?:\.\d+)?)\s*(?:DOZEN|DOZ|DZ)$/);
  if (dozMatch) return { baseUnit: 'PCS', conversionFactor: parseFloat(dozMatch[1]) * 12 };
  if (['PAIR', 'PAIRS'].includes(u)) return { baseUnit: 'PCS', conversionFactor: 2 };
  if (['SCORE'].includes(u)) return { baseUnit: 'PCS', conversionFactor: 20 };
  if (['GROSS'].includes(u)) return { baseUnit: 'PCS', conversionFactor: 144 };

  if (/^(?:KG|KGS|KILO|KILOGRAM|KILOGRAMS)$/.test(u)) return { baseUnit: 'GM', conversionFactor: 1000 };
  const explicitKg = u.match(/^(\d+(?:\.\d+)?)\s*(?:KG|KGS|KILO|KILOGRAM|KILOGRAMS)$/);
  if (explicitKg) return { baseUnit: 'GM', conversionFactor: parseFloat(explicitKg[1]) * 1000 };
  const explicitGm = u.match(/^(\d+(?:\.\d+)?)\s*(?:G|GM|GMS|GRAM|GRAMS)$/);
  if (explicitGm) return { baseUnit: 'GM', conversionFactor: parseFloat(explicitGm[1]) };
  if (/^(?:G|GM|GMS|GRAM|GRAMS)$/.test(u)) {
    const fromSize = parseWeightGrams(s);
    if (fromSize && fromSize > 0) return { baseUnit: 'GM', conversionFactor: fromSize };
    if (Number.isFinite(w) && w > 0) return { baseUnit: 'GM', conversionFactor: w * 1000 };
    return { baseUnit: 'GM', conversionFactor: 1 };
  }

  if (/^(?:L|LTR|LTRS|LITRE|LITRES|LITER|LITERS)$/.test(u)) return { baseUnit: 'ML', conversionFactor: 1000 };
  const explicitL = u.match(/^(\d+(?:\.\d+)?)\s*(?:L|LTR|LTRS|LITRE|LITRES|LITER|LITERS)$/);
  if (explicitL) return { baseUnit: 'ML', conversionFactor: parseFloat(explicitL[1]) * 1000 };
  const explicitMl = u.match(/^(\d+(?:\.\d+)?)\s*(?:ML)$/);
  if (explicitMl) return { baseUnit: 'ML', conversionFactor: parseFloat(explicitMl[1]) };
  if (/^(?:ML)$/.test(u)) {
    const fromSize = parseVolumeMl(s);
    if (fromSize && fromSize > 0) return { baseUnit: 'ML', conversionFactor: fromSize };
    return { baseUnit: 'ML', conversionFactor: 1 };
  }

  const explicitPcs = u.match(/^(\d+(?:\.\d+)?)\s*(?:PC|PCS|PIECE|PIECES|UNIT|UNITS)$/);
  if (explicitPcs) return { baseUnit: 'PCS', conversionFactor: parseFloat(explicitPcs[1]) };
  if (/^(?:PC|PCS|PIECE|PIECES|UNIT|UNITS)$/.test(u)) return { baseUnit: 'PCS', conversionFactor: 1 };

  const embeddedPcs = parsePackCount(u) || parsePackCount(s);
  if (embeddedPcs && embeddedPcs > 0) return { baseUnit: 'PCS', conversionFactor: embeddedPcs };
  const embeddedGm = parseWeightGrams(u);
  if (embeddedGm && embeddedGm > 0) return { baseUnit: 'GM', conversionFactor: embeddedGm };
  const embeddedMl = parseVolumeMl(u);
  if (embeddedMl && embeddedMl > 0) return { baseUnit: 'ML', conversionFactor: embeddedMl };

  return { baseUnit: 'PCS', conversionFactor: 1 };
}

function getVariantUom(variant) {
  if (!variant) return { baseUnit: 'PCS', conversionFactor: 1 };
  const inferred = inferUomMeta(variant.Unit, variant.Size, variant.Weight);
  const explicitBase = variant.BaseUnit ? String(variant.BaseUnit).trim().toUpperCase() : null;
  const explicitFactor = Number(variant.ConversionFactor);
  const baseUnit = explicitBase || inferred.baseUnit;
  const conversionFactor = Number.isFinite(explicitFactor) && explicitFactor > 0 ? explicitFactor : inferred.conversionFactor;
  return { baseUnit, conversionFactor };
}

async function syncShelfPoolStocks(tx, {
  productId,
  baseUnit,
  storeId,
  shelfId,
  baseOnHandDelta = 0,
  baseReservedDelta = 0,
  absoluteBaseOnHand = null
}) {
  const allProductVariants = await tx.variants.findMany({
    where: { ProductID: parseInt(productId, 10) }
  });
  const compatVariants = allProductVariants.filter(
    (v) => getVariantUom(v).baseUnit === baseUnit
  );
  if (compatVariants.length === 0) return [];

  const compatIds = compatVariants.map((v) => v.VariantID);
  const shelfFilter = shelfId !== undefined && shelfId !== null ? { ShelfID: parseInt(shelfId, 10) } : {};

  const existingRows = await tx.stocks.findMany({
    where: {
      StoreID: parseInt(storeId, 10),
      VariantID: { in: compatIds },
      ...shelfFilter
    }
  });

  let currentBaseOnHand = 0;
  let currentBaseReserved = 0;
  for (const row of existingRows) {
    const v = compatVariants.find((cv) => cv.VariantID === row.VariantID);
    const factor = getVariantUom(v).conversionFactor;
    const rowBaseOnHand = row.BaseOnHandQty !== null && row.BaseOnHandQty !== undefined
      ? Number(row.BaseOnHandQty)
      : (Number(row.OnHandQty || 0) * factor);
    const rowBaseResv = row.BaseReservedQty !== null && row.BaseReservedQty !== undefined
      ? Number(row.BaseReservedQty)
      : (Number(row.ReservedQty || 0) * factor);
    if (rowBaseOnHand > currentBaseOnHand) currentBaseOnHand = rowBaseOnHand;
    if (rowBaseResv > currentBaseReserved) currentBaseReserved = rowBaseResv;
  }

  const newBaseOnHand = absoluteBaseOnHand !== null
    ? Math.max(0, Number(absoluteBaseOnHand))
    : Math.max(0, currentBaseOnHand + Number(baseOnHandDelta || 0));
  const newBaseReserved = Math.max(0, currentBaseReserved + Number(baseReservedDelta || 0));
  const newBaseAvailable = Math.max(0, newBaseOnHand - newBaseReserved);
  const targetShelfId = shelfId !== undefined && shelfId !== null
    ? parseInt(shelfId, 10)
    : (existingRows[0]?.ShelfID ?? compatVariants[0]?.ShelfID ?? 1);

  const updatedRows = [];
  for (const v of compatVariants) {
    const { conversionFactor } = getVariantUom(v);
    const onHandQty = Math.floor((newBaseOnHand + 1e-9) / conversionFactor);
    const reservedQty = Math.floor((newBaseReserved + 1e-9) / conversionFactor);
    const availableQty = Math.floor((newBaseAvailable + 1e-9) / conversionFactor);

    const existing = existingRows.find((r) => r.VariantID === v.VariantID);
    if (existing) {
      const upd = await tx.stocks.update({
        where: { StockID: existing.StockID },
        data: {
          OnHandQty: onHandQty,
          ReservedQty: reservedQty,
          AvailableQty: availableQty,
          BaseOnHandQty: newBaseOnHand,
          BaseReservedQty: newBaseReserved,
          BaseAvailableQty: newBaseAvailable
        }
      });
      updatedRows.push(upd);
    } else {
      const created = await tx.stocks.create({
        data: {
          StoreID: parseInt(storeId, 10),
          VariantID: v.VariantID,
          ShelfID: targetShelfId,
          OnHandQty: onHandQty,
          ReservedQty: reservedQty,
          AvailableQty: availableQty,
          BaseOnHandQty: newBaseOnHand,
          BaseReservedQty: newBaseReserved,
          BaseAvailableQty: newBaseAvailable
        }
      });
      updatedRows.push(created);
    }
  }

  return updatedRows;
}

module.exports = {
  inferUomMeta,
  getVariantUom,
  syncShelfPoolStocks
};
