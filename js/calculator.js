export function computeBillSplit({
  total,
  fc,
  units,
  selectedFloor,
  selectedUnits,
  subPrev,
  subCurr,
  fac = 0,
  others = 0
}) {
  const requiredValues = { total, fc, units, selectedUnits };

  for (const [name, value] of Object.entries(requiredValues)) {
    if (value === null || value === undefined || value === '' || !Number.isFinite(Number(value))) {
      throw new Error(`${name} is missing or invalid.`);
    }
  }

  total = Number(total);
  fc = Number(fc);
  units = Number(units);
  selectedUnits = Number(selectedUnits);
  fac = Number(fac);
  others = Number(others);

  if (total <= 0) {
    throw new Error('Total Bill must be greater than 0.');
  }

  if (units <= 0) {
    throw new Error('Total Main Meter Units must be greater than 0.');
  }

  if (fc < 0 || fc > total) {
    throw new Error('Fixed Charge must be between 0 and Total Bill.');
  }

  if (selectedUnits < 0 || selectedUnits > units) {
    throw new Error(
      `${selectedFloor} units must be between 0 and Total Main Meter Units (${units}).`
    );
  }

  if (!['GND_Floor', 'First_Floor'].includes(selectedFloor)) {
    throw new Error('Please select a valid floor.');
  }

  if (!Number.isFinite(fac) || !Number.isFinite(others) || fac < 0 || others < 0) {
    throw new Error('FAC and Other Charges must be valid non-negative numbers.');
  }

  const inferredFloor =
    selectedFloor === 'GND_Floor' ? 'First_Floor' : 'GND_Floor';

  const inferredUnits = units - selectedUnits;

  const variableTotal = total - fc;
  const netRatePerUnit = variableTotal / units;
  const fixedShareEach = fc / 2;

  const selectedVariable = netRatePerUnit * selectedUnits;
  const inferredVariable = netRatePerUnit * inferredUnits;

  return {
    mode: 'split',
    total,
    fc,
    fac,
    others,
    units,
    netRatePerUnit,
    fixedShareEach,
    selectedFloor,
    inferredFloor,
    selectedUnits,
    inferredUnits,
    selectedVariable,
    inferredVariable,
    selectedTotal: fixedShareEach + selectedVariable,
    inferredTotal: fixedShareEach + inferredVariable,
    subPrev: subPrev ?? 'N/A',
    subCurr: subCurr ?? 'N/A'
  };
}

export function computeTaxDetails({ ec, goal, taxAmount, taxPct }) {
  if (
    ec === null ||
    ec === undefined ||
    ec === '' ||
    !Number.isFinite(Number(ec)) ||
    Number(ec) <= 0
  ) {
    throw new Error('Energy Charge (EC) must be greater than 0.');
  }

  ec = Number(ec);

  if (goal === 'percentage') {
    if (
      taxAmount === null ||
      taxAmount === undefined ||
      taxAmount === '' ||
      !Number.isFinite(Number(taxAmount)) ||
      Number(taxAmount) < 0
    ) {
      throw new Error('Tax Amount must be a valid non-negative number.');
    }

    taxAmount = Number(taxAmount);
    const calculatedPct = (taxAmount / ec) * 100;

    return {
      mode: 'tax',
      goal,
      ec,
      taxAmount,
      taxPct: calculatedPct,
      ecWithTax: ec + taxAmount
    };
  }

  if (goal === 'amount') {
    if (
      taxPct === null ||
      taxPct === undefined ||
      taxPct === '' ||
      !Number.isFinite(Number(taxPct)) ||
      Number(taxPct) < 0
    ) {
      throw new Error('Tax Percentage must be a valid non-negative number.');
    }

    taxPct = Number(taxPct);
    const calculatedAmount = ec * (taxPct / 100);

    return {
      mode: 'tax',
      goal,
      ec,
      taxAmount: calculatedAmount,
      taxPct,
      ecWithTax: ec + calculatedAmount
    };
  }

  throw new Error('Please select a valid tax calculation method.');
}
