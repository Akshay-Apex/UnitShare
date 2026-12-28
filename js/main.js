
import { scanElectricityBill, warmupPaddleOCR } from './ocr.js';
import { computeBillSplit } from './calculator.js';
import { renderCharts, getPrimaryChartImage, getSecondaryChartImage } from './charts.js';
import {
  buildReportMetadata,
  buildReportTablesHTML,
  exportReportPDF
} from './report.js?v=20261228-3';

const state = {
  entryMode: 'auto',
  tempScannedData: null,
  lastCalc: null,
  reportFilename: 'UnitShare_Report.pdf',
  previewUrl: null,
  scanRequestId: 0,
  zoomScale: 1,
  zoomX: 0,
  zoomY: 0,
  zoomDragging: false,
  taxDerivedField: null,
  taxOutputField: null,
  taxInputOrder: [],
  zoomStartX: 0,
  zoomStartY: 0
};

// --------------------------------------------------
// Helpers
// --------------------------------------------------

function getElement(id) {
  const element = document.getElementById(id);

  if (!element) {
    throw new Error(`Required HTML element not found: ${id}`);
  }

  return element;
}

// Returns null for missing/empty input.
// Preserves 0 as a valid number.
function readNumber(id) {
  const value = getElement(id).value.trim();

  if (value === '') return null;

  const number = Number(value);

  return Number.isFinite(number) ? number : null;
}

function formatCurrency(value) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) {
    return 'Not detected';
  }

  const amount = Number(value);
  return amount < 0 ? `−₹${Math.abs(amount).toFixed(2)}` : `₹${amount.toFixed(2)}`;
}

function formatOCRValue(value) {
  if (value === null || value === undefined || value === '') {
    return 'Not detected';
  }

  return value;
}

function formatConfidence(value) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) {
    return '';
  }

  return `(${Number(value).toFixed(1)}% conf)`;
}

function setPreview(file) {
  if (state.previewUrl) {
    URL.revokeObjectURL(state.previewUrl);
    state.previewUrl = null;
  }

  const preview = getElement('uploadedBillPreview');

  if (!file) {
    preview.removeAttribute('src');
    return;
  }

  state.previewUrl = URL.createObjectURL(file);
  preview.src = state.previewUrl;
}

function getLocalDateParts() {
  const today = new Date();

  const year = today.getFullYear();
  const month = String(today.getMonth() + 1).padStart(2, '0');
  const day = String(today.getDate()).padStart(2, '0');

  return {
    month: `${year}-${month}`,
    date: `${year}-${month}-${day}`
  };
}

// --------------------------------------------------
// Navigation
// --------------------------------------------------

function showView(viewId) {
  document.querySelectorAll('.view').forEach(view => {
    view.classList.add('hidden');
  });

  document.querySelectorAll('.nav-btn').forEach(button => {
    button.classList.remove('active');
  });

  const view = document.getElementById(viewId);
  const navButton = document.querySelector(
    `.nav-btn[data-view="${viewId}"]`
  );

  if (!view || !navButton) {
    throw new Error(`Cannot navigate to ${viewId}.`);
  }

  view.classList.remove('hidden');
  navButton.classList.add('active');
  requestAnimationFrame(() => view.scrollIntoView({ behavior: 'smooth', block: 'start' }));
}

// --------------------------------------------------
// Session reset
// --------------------------------------------------

function clearTempSessionData() {
  state.scanRequestId++;

  state.tempScannedData = null;
  state.lastCalc = null;

  [
    'in_total',
    'in_fc',
    'in_units',
    'in_ec',
    'in_tax_amount',
    'in_split_ec',
    'in_split_fac',
    'in_split_tax',
    'in_split_others',
    'selectedHouseUnits',
    'subPrev',
    'subCurr'
  ].forEach(id => {
    const element = getElement(id);
    element.value = '';
    element.readOnly = false;
  });

  getElement('in_tax_pct').value = '';
  state.taxDerivedField = null;
  state.taxOutputField = null;
  state.taxInputOrder = [];
  ['in_ec', 'in_tax_amount', 'in_tax_pct'].forEach(id => getElement(id).classList.remove('tax-derived-value'));
  getElement('inferredHouseUnits').value = '';
  getElement('submeterEntryMode').value = 'readings';
  getElement('readingEntryFields').classList.remove('hidden');

  getElement('verifyBox').classList.add('hidden');
  getElement('ocrStatus').classList.add('hidden');

  getElement('billImageInput').value = '';

  setPreview(null);

  ['navCalc', 'navResults', 'navReport'].forEach(id => {
    getElement(id).disabled = true;
  });
}

// --------------------------------------------------
// OCR review + live validation
// --------------------------------------------------

const OCR_REVIEW_FIELDS = [
  { id: 'ocr_finalRead', key: 'finalRead', confidence: 'finalRead' },
  { id: 'ocr_initialRead', key: 'initialRead', confidence: 'initialRead' },
  { id: 'ocr_units', key: 'units', confidence: 'units' },
  { id: 'ocr_fc', key: 'fc', confidence: 'fc' },
  { id: 'ocr_ec', key: 'ec', confidence: 'ec' },
  { id: 'ocr_fac', key: 'fac', confidence: 'fac' },
  { id: 'ocr_tax', key: 'tax', confidence: 'tax' },
  { id: 'ocr_others', key: 'others', confidence: 'others' },
  { id: 'ocr_total', key: 'total', confidence: 'total' },
  { id: 'ocr_lessedCons', key: 'lessedCons', confidence: 'lessedCons' },
  { id: 'ocr_netCons', key: 'netCons', confidence: 'netCons' }
];

function getReviewNumber(id) {
  const value = getElement(id).value.trim();
  if (value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function closeEnough(a, b, tolerance = 0.02) {
  return Number.isFinite(a) && Number.isFinite(b) &&
    Math.abs(a - b) <= tolerance;
}

function renderValidationItem(title, formula, status) {
  const stateLabel = status.state === 'pass'
    ? 'Passed'
    : status.state === 'fail'
      ? 'Check values'
      : 'Incomplete';

  return `<article class="validation-item ${status.state}">
    <span class="status">${stateLabel}</span>
    <strong>${title}</strong>
    <p>${formula}</p>
  </article>`;
}

function updateOCRValidations() {
  const v = {
    finalRead: getReviewNumber('ocr_finalRead'), initialRead: getReviewNumber('ocr_initialRead'),
    units: getReviewNumber('ocr_units'), fc: getReviewNumber('ocr_fc'), ec: getReviewNumber('ocr_ec'),
    fac: getReviewNumber('ocr_fac'), tax: getReviewNumber('ocr_tax'), others: getReviewNumber('ocr_others'),
    total: getReviewNumber('ocr_total'), lessedCons: getReviewNumber('ocr_lessedCons'), netCons: getReviewNumber('ocr_netCons')
  };
  const checks = [];
  const add = (name, expression, explanation, valid, complete) => {
    const status = !complete ? 'inconclusive' : valid ? 'pass' : 'fail';
    checks.push({ name, expression, explanation, status });
  };

  const meterComplete = [v.finalRead, v.initialRead, v.units].every(x => x !== null);
  const meterDifference = meterComplete ? v.finalRead - v.initialRead : null;
  add('Meter consumption', 'FINAL_READ − INITIAL_READ = UNITS',
    meterComplete ? `${v.finalRead} − ${v.initialRead} = ${meterDifference.toFixed(2)} units. Compared with bill consumption: ${v.units} units.` : 'Requires Final Read, Init Read and Consumption.',
    meterComplete && closeEnough(meterDifference, v.units, 0.01), meterComplete);

  const lessedComplete = [v.units, v.lessedCons, v.netCons].every(x => x !== null);
  const netCalculated = lessedComplete ? v.units - v.lessedCons : null;
  add('Net consumption', 'UNITS − LESSED_CONS = NET_CONS',
    lessedComplete ? `${v.units} − ${v.lessedCons} = ${netCalculated.toFixed(2)} units. Compared with bill net consumption: ${v.netCons} units.` : 'Requires Consumption, Lessed Cons and Net Cons.',
    lessedComplete && closeEnough(netCalculated, v.netCons, 0.01), lessedComplete);

  const financialComplete = [v.total, v.fc, v.ec, v.fac, v.tax, v.others].every(x => x !== null);
  const totalCalculated = financialComplete ? v.fc + v.ec + v.fac + v.tax + v.others : null;
  add('Bill component total', 'FC + EC + FAC + TAX + OTHERS = TOTAL',
    financialComplete ? `₹${v.fc.toFixed(2)} + ₹${v.ec.toFixed(2)} + ₹${v.fac.toFixed(2)} + ₹${v.tax.toFixed(2)} + (${formatCurrency(v.others)}) = ₹${totalCalculated.toFixed(2)}. Compared with bill total: ₹${v.total.toFixed(2)}.` : 'Requires FC, EC, FAC, Tax, Others and Total.',
    financialComplete && closeEnough(totalCalculated, v.total), financialComplete);

  const taxComplete = financialComplete;
  const taxCalculated = taxComplete ? (v.total - v.others) - (v.fc + v.ec + v.fac) : null;
  add('Tax cross-check', '(TOTAL − OTHERS) − (FC + EC + FAC) = TAX',
    taxComplete ? `(₹${v.total.toFixed(2)} − (${formatCurrency(v.others)})) − (₹${v.fc.toFixed(2)} + ₹${v.ec.toFixed(2)} + ₹${v.fac.toFixed(2)}) = ₹${taxCalculated.toFixed(2)}. Compared with extracted TAX: ₹${v.tax.toFixed(2)}.` : 'Requires all financial components.',
    taxComplete && closeEnough(taxCalculated, v.tax), taxComplete);

  const fcCalculated = taxComplete ? (v.total - v.others) - (v.ec + v.fac + v.tax) : null;
  add('Fixed charge cross-check', '(TOTAL − OTHERS) − (EC + FAC + TAX) = FC',
    taxComplete ? `(₹${v.total.toFixed(2)} − (${formatCurrency(v.others)})) − (₹${v.ec.toFixed(2)} + ₹${v.fac.toFixed(2)} + ₹${v.tax.toFixed(2)}) = ₹${fcCalculated.toFixed(2)}. Compared with bill FC: ₹${v.fc.toFixed(2)}.` : 'Requires all financial components.',
    taxComplete && closeEnough(fcCalculated, v.fc), taxComplete);

  getElement('validationList').innerHTML = checks.map(check => {
    const label = check.status === 'pass' ? 'Passed' : check.status === 'fail' ? 'Check values' : 'Incomplete';
    const explanation = check.status === 'inconclusive'
      ? 'Enter the required bill values to run this check.'
      : check.explanation;
    return `<article class="validation-item ${check.status}">
      <span class="status">${label}</span>
      <strong>${check.name}</strong>
      <code class="validation-formula">${check.expression}</code>
      <p class="validation-math">${explanation}</p>
    </article>`;
  }).join('');

  const completed = checks.filter(x => x.status !== 'inconclusive').length;
  const passed = checks.filter(x => x.status === 'pass').length;
  const failed = checks.filter(x => x.status === 'fail').length;
  const summary = getElement('validationSummary');
  if (!completed) { summary.textContent = 'Waiting for values'; summary.className = 'validation-summary'; }
  else if (failed) { summary.textContent = `${failed} check${failed === 1 ? '' : 's'} need attention`; summary.className = 'validation-summary validation-failed'; }
  else if (completed === checks.length) { summary.textContent = 'All checks passed'; summary.className = 'validation-summary validation-passed'; }
  else { summary.textContent = `${passed} passed · ${checks.length - completed} incomplete`; summary.className = 'validation-summary'; }

  const actualEcPerUnit = v.ec !== null && v.units > 0 ? v.ec / v.units : null;
  const inferredTaxRate = v.tax !== null && v.ec !== null && v.ec > 0 ? v.tax / v.ec * 100 : null;
  getElement('actualTaxAmount').textContent = v.tax === null ? '—' : formatCurrency(v.tax);
  getElement('inferredTaxRate').textContent = inferredTaxRate === null ? '—' : `${inferredTaxRate.toFixed(2)}%`;
  getElement('actualUnitPrice').textContent = actualEcPerUnit === null ? '—' : `${formatCurrency(actualEcPerUnit)} / unit`;
  getElement('totalUnitsMetric').textContent = v.units === null ? '—' : `${v.units.toLocaleString('en-IN')} units`;
  return { ...v, validationRows: checks.map(x => ({ name: x.name, expression: x.expression, explanation: x.explanation, result: x.status })) };
}

function displayOCRResults(extracted) {
  const confidence = extracted.confidence || {};
  const fieldDetails = extracted.fields || {};

  OCR_REVIEW_FIELDS.forEach(field => {
    const input = getElement(field.id);
    const value = extracted[field.key];
    const score = fieldDetails[field.key]?.confidence?.agreement ?? confidence[field.confidence] ?? null;

    input.value = value === null || value === undefined ? '' : value;
    input.classList.remove('user-edited', 'confidence-low', 'confidence-midlow', 'confidence-midhigh', 'confidence-high');
    input.dataset.originalValue = input.value;

    if (score !== null && score !== undefined && Number.isFinite(Number(score))) {
      const numericScore = Number(score);
      const band = numericScore < 40 ? 'confidence-low'
        : numericScore < 60 ? 'confidence-midlow'
          : numericScore < 80 ? 'confidence-midhigh'
            : 'confidence-high';
      input.classList.add(band);
      input.title = `${numericScore.toFixed(1)}% agreement across OCR passes`;
    } else {
      input.classList.add('confidence-midlow');
      input.title = 'Agreement score not available';
    }
  });

  const badge = getElement('v_auditBadge');
  const arithmeticStatus = extracted.arithmeticStatus ??
    (extracted.arithmeticValid === true ? 'passed'
      : extracted.arithmeticValid === false ? 'failed' : 'not_checkable');

  if (arithmeticStatus === 'passed') {
    badge.textContent = 'OCR arithmetic check passed · Please review the extracted values below.';
    badge.style.background = '#f0f8f4';
    badge.style.color = '#237b55';
  } else if (arithmeticStatus === 'failed') {
    badge.textContent = 'OCR arithmetic check found a mismatch · Review the highlighted values.';
    badge.style.background = '#fff5f3';
    badge.style.color = '#bd4b3f';
  } else {
    badge.textContent = 'OCR arithmetic check is inconclusive · Some values may be missing.';
    badge.style.background = '#fff9ed';
    badge.style.color = '#a66a16';
  }

  updateOCRValidations();
}

function approveExtractedData() {
  if (!state.tempScannedData) return;

  const editedValues = updateOCRValidations();
  OCR_REVIEW_FIELDS.forEach(field => {
    if (editedValues[field.key] !== null) {
      state.tempScannedData[field.key] = editedValues[field.key];
    }
  });

  populateFromTempScan();
  getElement('navCalc').disabled = false;
  applyModeConstraints();
  showView('view-calc');
}

// --------------------------------------------------
// OCR upload and scanning
// --------------------------------------------------

async function handleBillUpload(event) {
  const file = event.target.files.item(0);

  if (!file) return;

  const requestId = ++state.scanRequestId;

  setPreview(file);

  const status = getElement('ocrStatus');
  const stage = getElement('ocrStageText');
  const progress = getElement('ocrProgress');

  status.classList.remove('hidden');
  getElement('verifyBox').classList.add('hidden');

  stage.textContent = 'Preparing bill image...';
  progress.textContent = '0%';
  getElement('ocrProgressBar').style.transform = 'scaleX(0)';

  try {
    const extracted = await scanElectricityBill(file, (pct, details) => {
      // Ignore progress from an older scan.
      if (requestId !== state.scanRequestId) return;

      const normalizedProgress = Math.max(0, Math.min(100, Number(pct) || 0));
      const progressBar = getElement('ocrProgressBar');
      // Update the label and fill together; transform avoids Android's delayed
      // width/flex repaint, which could leave the fill one OCR stage behind.
      progress.textContent = `${normalizedProgress}%`;
      progressBar.style.transform = `scaleX(${normalizedProgress / 100})`;

      if (details?.message) {
        stage.textContent = details.message;
      }
    });
    

    // Ignore an older scan if another upload started meanwhile.
    if (requestId !== state.scanRequestId) return;

    if (!extracted) {
      throw new Error('OCR returned no result.');
    }

    window.ocrDebugResult = extracted;

    state.tempScannedData = extracted;

    displayOCRResults(extracted);

    status.classList.add('hidden');
    getElement('verifyBox').classList.remove('hidden');
    requestAnimationFrame(() => getElement('verifyBox').scrollIntoView({ behavior: 'smooth', block: 'start' }));

  } catch (error) {
    if (requestId !== state.scanRequestId) return;

    status.classList.add('hidden');

    alert(
      `OCR Error: ${error.message}. Switching to Manual Mode.`
    );

    setEntryMode('manual');
  }
}

// --------------------------------------------------
// Entry modes
// --------------------------------------------------

function setEntryMode(mode) {
  state.entryMode = mode;
  getElement('entryModeSelect').value = mode;
  getElement('autoPanel').classList.toggle('hidden', mode !== 'auto');
  getElement('manualIntroPanel').classList.toggle('hidden', mode !== 'manual');

  updateManualModeFields();

  if (mode === 'manual') {
    clearTempSessionData();
  }
}

// --------------------------------------------------
// Transfer OCR results into calculator
// --------------------------------------------------

function populateOCRField(inputId, value, confidence) {
  const input = getElement(inputId);

  // Null means unreadable. Zero is a valid OCR result.
  if (value === null || value === undefined || value === '') {
    input.value = '';
    input.readOnly = false;
    return;
  }

  input.value = value;

  // Lock only values with sufficient reported confidence.
  // Missing confidence means the user should be able to correct it.
  input.readOnly =
    confidence !== null &&
    confidence !== undefined &&
    Number.isFinite(Number(confidence)) &&
    Number(confidence) >= 60;
}

function populateFromTempScan() {
  const data = state.tempScannedData;

  if (!data) return;

  const confidence = data.confidence || {};

  populateOCRField('in_total', data.total, confidence.total);
  populateOCRField('in_fc', data.fc, confidence.fc);
  populateOCRField('in_units', data.units, confidence.units);
  populateOCRField('in_ec', data.ec, confidence.ec);
  populateOCRField('in_tax_amount', data.tax, confidence.tax);
  // These two fields belong to the editable live tax calculator. OCR confidence
  // must not lock them; any pair of EC, tax amount and tax rate is valid input.
  getElement('in_ec').readOnly = false;
  getElement('in_tax_amount').readOnly = false;
  getElement('in_tax_pct').readOnly = false;
  populateOCRField('in_split_ec', data.ec, confidence.ec);
  populateOCRField('in_split_fac', data.fac, confidence.fac);
  populateOCRField('in_split_tax', data.tax, confidence.tax);
  populateOCRField('in_split_others', data.others, confidence.others);

}

// --------------------------------------------------
// Calculator mode constraints
// --------------------------------------------------

function applyModeConstraints() {
  const mode = getElement('calcModeSelect').value;
  const isTax = mode === 'tax';

  getElement('splitSection').classList.toggle('hidden', isTax);
  getElement('taxSection').classList.toggle('hidden', !isTax);
  getElement('btnCalculate').classList.toggle('hidden', isTax);
  const canReport = !isTax && state.lastCalc?.mode === 'split';
  getElement('btnOpenReportModal').classList.toggle('hidden', !canReport);
  getElement('navReport').disabled = !canReport;

  if (isTax) {
    // Tax calculation stays on this page. All three fields must remain editable:
    // OCR confidence locks apply to bill-review fields, not this what-if calculator.
    ['in_ec', 'in_tax_amount', 'in_tax_pct'].forEach(id => {
      getElement(id).readOnly = false;
      getElement(id).disabled = false;
    });
    getElement('navResults').disabled = true;
    getElement('navReport').disabled = true;
    updateLiveTaxCalculation(null);
  } else {
    getElement('navResults').disabled = !state.lastCalc || state.lastCalc.mode !== 'split';
  }
  updateFloorLabelsAndUnits();
}

function selectTaxOutput(fieldId) {
  const ids = ['in_ec', 'in_tax_amount', 'in_tax_pct'];
  if (!ids.includes(fieldId)) return;

  state.taxOutputField = fieldId;
  state.taxDerivedField = null;
  state.taxInputOrder = ids.filter(id => id !== fieldId);
  getElement(fieldId).value = '';
  updateLiveTaxCalculation(null);
}

function updateLiveTaxCalculation(changedId) {
  const ids = ['in_ec', 'in_tax_amount', 'in_tax_pct'];
  const values = Object.fromEntries(ids.map(id => [id, readNumber(id)]));

  // Editing the chosen output returns the calculator to automatic mode.
  if (changedId && changedId === state.taxOutputField) {
    state.taxOutputField = null;
    state.taxInputOrder = ids.filter(id => id !== changedId && values[id] !== null);
    state.taxInputOrder.push(changedId);
  }

  if (state.taxInputOrder.length === 0) {
    state.taxInputOrder = ids.filter(id => values[id] !== null);
  }

  if (changedId) {
    if (values[changedId] === null) {
      const previousDerived = state.taxDerivedField;
      state.taxInputOrder = state.taxInputOrder.filter(id => id !== changedId);
      if (previousDerived && previousDerived !== changedId) getElement(previousDerived).value = '';
      state.taxDerivedField = null;
    } else {
      state.taxInputOrder = state.taxInputOrder.filter(id => id !== changedId);
      state.taxInputOrder.push(changedId);
    }
  }

  let targetId = state.taxOutputField;
  let sourcePair;
  if (targetId) {
    sourcePair = ids.filter(id => id !== targetId && values[id] !== null);
    if (sourcePair.length < 2) {
      getElement(targetId).value = '';
      values[targetId] = null;
      state.taxDerivedField = null;
    }
  } else {
    const availableInputs = state.taxInputOrder.filter(id => values[id] !== null);
    sourcePair = availableInputs.slice(-2);
    targetId = ids.find(id => !sourcePair.includes(id));
  }

  if (sourcePair.length === 2 && targetId) {
    let derived = null;
    if (targetId === 'in_ec' && values.in_tax_pct > 0) derived = values.in_tax_amount / (values.in_tax_pct / 100);
    else if (targetId === 'in_tax_amount' && values.in_ec >= 0 && values.in_tax_pct >= 0) derived = values.in_ec * (values.in_tax_pct / 100);
    else if (targetId === 'in_tax_pct' && values.in_ec > 0) derived = values.in_tax_amount / values.in_ec * 100;

    if (derived !== null && Number.isFinite(derived) && derived >= 0) {
      const rounded = Number(derived.toFixed(targetId === 'in_tax_pct' ? 4 : 2));
      getElement(targetId).value = String(rounded);
      values[targetId] = rounded;
      state.taxDerivedField = targetId;
    } else {
      getElement(targetId).value = '';
      values[targetId] = null;
      state.taxDerivedField = null;
    }
  } else if (!state.taxOutputField) {
    state.taxDerivedField = null;
  }

  ids.forEach(id => {
    getElement(id).classList.toggle('tax-derived-value', id === state.taxDerivedField);
    const card = getElement(id).closest('.tax-live-field');
    const isOutput = id === state.taxOutputField || id === state.taxDerivedField;
    card.classList.toggle('tax-output-selected', isOutput);
    const toggle = card.querySelector('.tax-output-toggle');
    toggle.classList.toggle('is-selected', isOutput);
    toggle.setAttribute('aria-pressed', String(isOutput));
    toggle.textContent = isOutput ? '✓ Output selected' : 'Set as output';
  });

  const taxHints = {
    in_ec: ['taxEcHint', 'Blue · Bill component'],
    in_tax_amount: ['taxAmountHint', 'Orange · Bill component'],
    in_tax_pct: ['taxPctHint', 'Green · Rate']
  };
  ids.forEach(id => {
    const [hintId, normalText] = taxHints[id];
    getElement(hintId).textContent = id === state.taxDerivedField || id === state.taxOutputField ? 'Calculated output' : normalText;
  });
}


// --------------------------------------------------
// Floor and unit calculations
// --------------------------------------------------

function updateFloorLabelsAndUnits() {
  const selectedFloor = getElement('selectedFloor').value;

  const inferredFloor =
    selectedFloor === 'GND_Floor'
      ? 'First_Floor'
      : 'GND_Floor';

  getElement('inferredFloorDisplay').value = inferredFloor;

  getElement('lblSelectedUnits').textContent =
    `${selectedFloor.replace('_', ' ')} · Units consumed`;

  getElement('lblInferredUnits').textContent =
    `${inferredFloor.replace('_', ' ')} · Units (inferred)`;

  const totalUnits = readNumber('in_units');
  const selectedUnits = readNumber('selectedHouseUnits');

  if (totalUnits === null || selectedUnits === null) {
    getElement('inferredHouseUnits').value = '';
    return;
  }

  getElement('inferredHouseUnits').value =
    Math.max(0, totalUnits - selectedUnits);
}

// --------------------------------------------------
// Calculator execution
// --------------------------------------------------

function calculateBill() {
  const mode = getElement('calcModeSelect').value;

  try {
    if (mode === 'split') {
      const currentReading = getElement('subCurr').value.trim();

      const scannedFAC = state.tempScannedData?.fac;
      const scannedOthers = state.tempScannedData?.others;

      state.lastCalc = computeBillSplit({
        total: readNumber('in_total'),
        fc: readNumber('in_fc'),
        units: readNumber('in_units'),

        selectedFloor: getElement('selectedFloor').value,

        selectedUnits: readNumber('selectedHouseUnits'),

        subPrev: getElement('subPrev').value,
        subCurr: currentReading,

        // These are informational here: the split calculation
        // already uses Total - FC for the variable component.
        fac:
          scannedFAC === null || scannedFAC === undefined
            ? 0
            : scannedFAC,

        // computeBillSplit validates this informational argument as non-negative.
        // The signed OCR value is preserved separately in billDetails below.
        others:
          scannedOthers === null || scannedOthers === undefined || !Number.isFinite(Number(scannedOthers))
            ? 0
            : Math.abs(Number(scannedOthers))
      });

      const scanned = state.tempScannedData || {};
      const billDetails = {
        fc: readNumber('in_fc'),
        ec: readNumber('in_split_ec') ?? scanned.ec ?? null,
        fac: readNumber('in_split_fac') ?? scanned.fac ?? null,
        tax: readNumber('in_split_tax') ?? scanned.tax ?? null,
        others: readNumber('in_split_others') ?? scanned.others ?? null,
        validationRows: state.tempScannedData ? updateOCRValidations().validationRows : []
      };
      state.lastCalc.billDetails = billDetails;
      state.lastCalc.submeterMode = getElement('submeterEntryMode').value;

    } else {
      throw new Error('Use the live tax calculator fields to calculate tax values.');
    }

    renderSummaryCards(state.lastCalc);

    renderCharts(
      state.lastCalc,
      getElement('primaryChart'),
      getElement('secondaryChart'),
      getElement('secondaryChartBox')
    );

    getElement('navResults').disabled = false;
    getElement('navReport').disabled = state.lastCalc.mode !== 'split';
    getElement('btnOpenReportModal').classList.toggle('hidden', state.lastCalc.mode !== 'split');

    showView('view-results');

  } catch (error) {
    alert(error.message);
  }
}

// --------------------------------------------------
// Summary cards
// --------------------------------------------------

function renderSummaryCards(calc) {
  if (calc.mode === 'tax') {
    getElement('summaryOutput').innerHTML =
      '<div class="stat-box">' +
        '<small>Energy Charge (EC)</small>' +
        '<div style="font-size:1.3rem;font-weight:700;">₹' +
          calc.ec.toFixed(2) +
        '</div>' +
      '</div>' +

      '<div class="stat-box">' +
        '<small>Tax Percentage</small>' +
        '<div style="font-size:1.3rem;font-weight:700;">' +
          calc.taxPct.toFixed(2) +
          '%' +
        '</div>' +
      '</div>' +

      '<div class="stat-box">' +
        '<small>Tax Amount</small>' +
        '<div style="font-size:1.3rem;font-weight:700;">₹' +
          calc.taxAmount.toFixed(2) +
        '</div>' +
      '</div>';

    return;
  }

  getElement('summaryOutput').innerHTML =
    '<div class="stat-box floor-result-card ' + (calc.selectedFloor === 'GND_Floor' ? 'ground-floor-card' : 'first-floor-card') + '">' +
      '<small class="result-card-heading"><span>' +
        (calc.selectedFloor === 'GND_Floor' ? 'Ground Floor' : 'First Floor') +
        '</span><span>(' + calc.selectedUnits + ' units)</span></small>' +
      '<div style="font-size:1.3rem;font-weight:700;">₹' +
        calc.selectedTotal.toFixed(2) +
      '</div>' +
    '</div>' +

    '<div class="stat-box floor-result-card ' + (calc.inferredFloor === 'GND_Floor' ? 'ground-floor-card' : 'first-floor-card') + '">' +
      '<small class="result-card-heading"><span>' +
        (calc.inferredFloor === 'GND_Floor' ? 'Ground Floor' : 'First Floor') +
        '</span><span>(' + calc.inferredUnits + ' units · Inferred)</span></small>' +
      '<div style="font-size:1.3rem;font-weight:700;">₹' +
        calc.inferredTotal.toFixed(2) +
      '</div>' +
    '</div>' +

    '<div class="stat-box insight-variable-card">' +
      '<small class="result-card-heading">Variable bill<br><span>TOTAL − FC</span></small>' +
      '<div style="font-size:1.3rem;font-weight:700;">₹' + (calc.total - calc.fc).toFixed(2) + '</div>' +
    '</div>' +
    '<div class="stat-box insight-fixed-card">' +
      '<small class="result-card-heading">Fixed share per floor<br><span>FC ÷ 2</span></small>' +
      '<div style="font-size:1.3rem;font-weight:700;">₹' + calc.fixedShareEach.toFixed(2) + '</div>' +
    '</div>' +
    '<div class="stat-box insight-rate-card">' +
      '<small class="result-card-heading">Variable rate<br><span>Per unit</span></small>' +
      '<div style="font-size:1.3rem;font-weight:700;">₹' + calc.netRatePerUnit.toFixed(2) + ' / unit</div>' +
    '</div>';
}

// --------------------------------------------------
// Report generation
// --------------------------------------------------

function openReportModal() {
  if (!state.lastCalc || state.lastCalc.mode !== 'split') {
    alert('Please calculate the bill before generating a report.');
    return;
  }

  getElement('calendarModal').classList.remove('hidden');
}

function confirmReport() {
  try {
    const monthValue = getElement('billingMonthInput').value;
    const dateValue = getElement('issueDateInput').value;

    if (!monthValue || !dateValue) {
      throw new Error(
        'Please select both Billing Month/Year and Report Date.'
      );
    }

    if (!state.lastCalc || state.lastCalc.mode !== 'split') {
      throw new Error('PDF reports are available for bill-split calculations only.');
    }

    const metadata = buildReportMetadata(
      monthValue,
      dateValue
    );

    state.reportFilename = metadata.filename;

    getElement('repPeriodText').textContent =
      `Billing Period: ${metadata.billingLabel}`;

    getElement('repDateText').textContent =
      metadata.formattedIssueDate;

    getElement('repTablesContainer').innerHTML =
      buildReportTablesHTML(state.lastCalc);

    getElement('repChartImg').src = getPrimaryChartImage(getElement('primaryChart'));
    const secondChartImage = getElement('repChartImgSecondary');
    const secondaryCanvas = getElement('secondaryChart');
    if (state.lastCalc.mode === 'split') {
      secondChartImage.src = getSecondaryChartImage(secondaryCanvas);
      secondChartImage.closest('.report-chart-panel').classList.remove('hidden');
    } else {
      secondChartImage.removeAttribute('src');
      secondChartImage.closest('.report-chart-panel').classList.add('hidden');
    }

    getElement('calendarModal').classList.add('hidden');

    getElement('navReport').disabled = false;

    showView('view-report');

  } catch (error) {
    alert(error.message);
  }
}

async function downloadReport() {
  try {
    await exportReportPDF(getElement('reportCaptureArea'), state.reportFilename, false);
  } catch (error) {
    alert(`Report download failed: ${error.message}`);
  }
}

async function shareReport() {
  try {
    await exportReportPDF(getElement('reportCaptureArea'), state.reportFilename, true);
  } catch (error) {
    alert(`Report sharing failed: ${error.message}`);
  }
}

// --------------------------------------------------
// Initialization
// --------------------------------------------------

document.addEventListener('DOMContentLoaded', () => {
  // Use local date, not UTC.
  const localDate = getLocalDateParts();

  getElement('billingMonthInput').value = localDate.month;
  getElement('issueDateInput').value = localDate.date;

  // Navigation.
  document.querySelectorAll('.nav-btn').forEach(button => {
    button.addEventListener('click', () => {
      if (!button.disabled) {
        showView(button.dataset.view);
      }
    });
  });

  // Single entry-mode selector. Automatic is the default on every fresh load.
  getElement('entryModeSelect').addEventListener('change', event => {
    setEntryMode(event.target.value);
  });

  getElement('btnProceedManual').addEventListener('click', () => {
    getElement('navCalc').disabled = false;

    applyModeConstraints();

    showView('view-calc');
  });

  getElement('btnResetCalc').addEventListener('click', () => {
    clearTempSessionData();

    setEntryMode('auto');

    showView('view-source');
  });

  // OCR upload.
  getElement('billImageInput').addEventListener(
    'change',
    handleBillUpload
  );

  // OCR review actions.
  getElement('btnVerifyYes').addEventListener('click', approveExtractedData);

  getElement('btnVerifyNo').addEventListener('click', () => {
    setEntryMode('manual');
    getElement('navCalc').disabled = false;
    applyModeConstraints();
    showView('view-calc');
  });

  OCR_REVIEW_FIELDS.map(field => field.id).forEach(id => {
    getElement(id).addEventListener('input', event => {
      const input = event.currentTarget;
      input.classList.add('user-edited');
      input.classList.remove('confidence-low', 'confidence-midlow', 'confidence-midhigh', 'confidence-high');
      updateOCRValidations();
    });
  });

  // Calculator mode.
  getElement('calcModeSelect').addEventListener(
    'change',
    applyModeConstraints
  );

  getElement('selectedFloor').addEventListener(
    'change',
    updateFloorLabelsAndUnits
  );

  // Submeter entry mode: reading difference or direct consumption.
  const syncSubmeterMode = () => {
    const readingMode = getElement('submeterEntryMode').value === 'readings';
    getElement('readingEntryFields').classList.toggle('hidden', !readingMode);
    getElement('selectedHouseUnits').readOnly = readingMode;
    getElement('selectedHouseUnits').placeholder = '';
    if (!readingMode) {
      getElement('subPrev').value = '';
      getElement('subCurr').value = '';
      getElement('selectedHouseUnits').value = '';
    } else {
      const previous = readNumber('subPrev');
      const current = readNumber('subCurr');
      getElement('selectedHouseUnits').value = previous !== null && current !== null && current >= previous ? current - previous : '';
    }
    updateFloorLabelsAndUnits();
  };
  getElement('submeterEntryMode').addEventListener('change', syncSubmeterMode);
  syncSubmeterMode();
  ['subPrev', 'subCurr'].forEach(id => {
    getElement(id).addEventListener('input', () => {
      const previous = readNumber('subPrev');
      const current = readNumber('subCurr');
      if (previous !== null && current !== null && current >= previous) getElement('selectedHouseUnits').value = current - previous;
      else getElement('selectedHouseUnits').value = '';
      updateFloorLabelsAndUnits();
    });
  });

  ['selectedHouseUnits', 'in_units'].forEach(id => {
    getElement(id).addEventListener(
      'input',
      updateFloorLabelsAndUnits
    );
  });

  // Live tax calculator: any two values derive the third.
  ['in_ec', 'in_tax_amount', 'in_tax_pct'].forEach(id => {
    getElement(id).addEventListener('input', () => updateLiveTaxCalculation(id));
  });
  document.querySelectorAll('[data-tax-output]').forEach(button => {
    button.addEventListener('click', () => selectTaxOutput(button.dataset.taxOutput));
  });

  // Calculate.
  getElement('btnCalculate').addEventListener(
    'click',
    calculateBill
  );

  // Report modal.
  getElement('btnOpenReportModal').addEventListener(
    'click',
    openReportModal
  );

  getElement('btnCancelModal').addEventListener('click', () => {
    getElement('calendarModal').classList.add('hidden');
  });

  getElement('btnConfirmReport').addEventListener(
    'click',
    confirmReport
  );

  // Report export.
  getElement('btnDownloadReport').addEventListener(
    'click',
    downloadReport
  );

  getElement('btnShareReport').addEventListener(
    'click',
    shareReport
  );

  // OCR model lifecycle. sessionStorage remembers the tab session, while the
  // actual engine is initialized again after a hard refresh (JS memory is reset).
  const wasReadyInTab = sessionStorage.getItem('unitshare_ocr_model_ready') === '1';
  getElement('modelStatusText').textContent = wasReadyInTab
    ? 'Model files were prepared earlier in this tab. Reinitializing the browser engine…'
    : 'Preparing PP-OCRv6 Tiny for this browser tab.';
  warmupPaddleOCR().then(() => {
    sessionStorage.setItem('unitshare_ocr_model_ready', '1');
    getElement('modelStatusTitle').textContent = 'PaddleOCR model ready';
    getElement('modelStatusText').textContent = 'PP-OCRv6 Tiny · Engine initialized for this page. Ready to scan.';
    getElement('modelStatusTag').textContent = 'READY';
    getElement('modelStatusCard').classList.add('model-ready');
    getElement('ocrPoweredTag').classList.add('ocr-model-ready');
  }).catch(error => {
    getElement('modelStatusTitle').textContent = 'OCR model could not load';
    getElement('modelStatusText').textContent = error.message || 'Check your connection and refresh the page.';
    getElement('modelStatusTag').textContent = 'OFFLINE';
    getElement('modelStatusCard').classList.add('model-error');
    getElement('ocrPoweredTag').classList.remove('ocr-model-ready');
  });

  // Original uploaded image viewer: wheel zoom + pointer drag.
  const zoomModal = getElement('billZoomModal');
  const zoomImage = getElement('zoomBillImage');
  const zoomViewport = getElement('zoomViewport');
  const applyZoom = () => { zoomImage.style.transform = `translate(${state.zoomX}px, ${state.zoomY}px) scale(${state.zoomScale})`; };
  const resetZoom = () => { state.zoomScale = 1; state.zoomX = 0; state.zoomY = 0; applyZoom(); };
  const openZoom = () => { if (!state.previewUrl) return; zoomImage.src = state.previewUrl; resetZoom(); zoomModal.classList.remove('hidden'); };
  getElement('openBillZoom').addEventListener('click', openZoom);
  getElement('closeBillZoom').addEventListener('click', () => zoomModal.classList.add('hidden'));
  getElement('zoomIn').addEventListener('click', () => { state.zoomScale = Math.min(5, state.zoomScale + .25); applyZoom(); });
  getElement('zoomOut').addEventListener('click', () => { state.zoomScale = Math.max(1, state.zoomScale - .25); if (state.zoomScale === 1) { state.zoomX = 0; state.zoomY = 0; } applyZoom(); });
  getElement('zoomReset').addEventListener('click', resetZoom);
  zoomViewport.addEventListener('wheel', event => { event.preventDefault(); state.zoomScale = Math.max(1, Math.min(5, state.zoomScale + (event.deltaY < 0 ? .15 : -.15))); applyZoom(); }, { passive: false });
  zoomImage.addEventListener('pointerdown', event => { state.zoomDragging = true; state.zoomStartX = event.clientX - state.zoomX; state.zoomStartY = event.clientY - state.zoomY; zoomImage.setPointerCapture(event.pointerId); });
  zoomImage.addEventListener('pointermove', event => { if (!state.zoomDragging || state.zoomScale <= 1) return; state.zoomX = event.clientX - state.zoomStartX; state.zoomY = event.clientY - state.zoomStartY; applyZoom(); });
  ['pointerup','pointercancel'].forEach(name => zoomImage.addEventListener(name, () => { state.zoomDragging = false; }));
  zoomModal.addEventListener('click', event => { if (event.target === zoomModal) zoomModal.classList.add('hidden'); });

  // Initial state.
  setEntryMode('auto');
  applyModeConstraints();
});



// Manual mode Field hiding 
function updateManualModeFields() {
  const modeDropdown = document.getElementById('entryModeSelect');

  if (!modeDropdown) return;

  const isManual = modeDropdown.value === 'manual';

  document.getElementById('facReferenceField').hidden = isManual;
  document.getElementById('othersReferenceField').hidden = isManual;
}