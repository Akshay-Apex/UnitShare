# UnitShare — Electricity Bill Splitter

Version: 4.1

UnitShare is a browser-based electricity bill review and two-floor bill-splitting tool. It supports automatic bill OCR, manual entry, live tax calculations, bill validation, charts and PDF reports for bill splits.

## Run locally
1. Extract the project folder.
2. Open `index.html` through a local static server (for example, VS Code Live Server).
3. Keep an internet connection available for the OCR model and CDN-hosted chart/PDF libraries.

## Project files
- `index.html` — application layout and workflow.
- `style.css` — responsive styling and report layout.
- `js/main.js` — UI state, OCR review, calculator flow and navigation.
- `js/ocr.js` — bill image OCR pipeline.
- `js/calculator.js` — bill split and tax calculations.
- `js/charts.js` — result charts.
- `js/report.js` — report generation and PDF export.
- `favicon.svg` — UnitShare browser icon.

## Calculation note
The two-floor split continues to use the existing calculation: split the variable bill (`TOTAL − FC`) by total meter units, then add half of the fixed charge to each floor. Optional energy/tax fields are reference details for validation and reporting; they do not change the split formula.

The tax calculator accepts any two of Energy Charge (EC), Tax Amount, and Tax Rate (%) and calculates the third automatically. PDF reports are available for bill-split calculations, not standalone tax calculations.


## Version 3

- Calculates the report-only amount before deduction / subsidy as Total + ABS(Others).
- Expands Results & Insights with overall, floor-wise, consumption, bill composition, distribution, and reconciliation summaries.
- Updates successful bill validation wording to Verified and separates formulas from verification details.


## Version 4

- Treats an omitted Others value as ₹0.00 for the before-deduction calculation and report, while leaving the input blank.
- Applies consistent blue First Floor and green Ground Floor styling to floor-entry text, labels, controls, and input surfaces.
- Aligns all four Results & Insights summary-card heading spacing.
- Rotates the live horizontal bar chart's numeric axis labels to 45 degrees, matching the report chart.
- Leaves PDF sharing code and the existing bill-splitting formula unchanged.


## Version 5.0.1 — Calculator and floor-theme correction

- Fixed the calculator `scannedOthers` reference by defining it from the entered Others field first, then OCR data, with zero only as a final fallback.
- Preserved the signed Others amount in bill details and used its absolute value only for the calculator validation argument.
- Restored the softer V3 floor-panel color treatment by removing the stronger V4 input and panel tint overrides.
- Kept the Results & Insights KPI spacing normalization.


## Version 6.0
- Centered the OCR model-ready checkmark and READY indicator in mobile layouts.
- Made floor theme colors consistent across headings, labels, form controls, borders, and focus states while retaining the muted V3 palette.
- Reduced padding on the First Floor and Ground Floor summary KPI cards without enlarging the other summary cards.
- Kept the Report tab locked until Generate Report is completed; recalculating invalidates the previous report.


## Version 7.0
- Switching between Automatic and Manual now starts a clean session and clears all previous OCR, calculator, results, charts, and report data.
- Uploading a replacement bill clears the previous session and locks downstream workflow sections until the new bill is reviewed and approved.
- Workflow navigation is sequential: Calculator follows approved input, Results follows a successful calculation, and Report unlocks only after Generate Report is completed.
- Fixed locked-view navigation so attempting a disabled destination cannot hide the active screen.
- Reduced excess top spacing above values in all four Results & Insights KPI cards without changing unrelated cards.

## Version 8.0 — OCR memory and mode-switch handling
- Forces PaddleOCR inference to the CPU/WASM backend in both worker and main-thread fallback modes to avoid WebGPU video-memory exhaustion.
- Sets detection and recognition batch sizes to one to reduce peak inference memory use.
- Keeps the Automatic/Manual selector enabled during scanning. Switching modes immediately clears the current image and session data and invalidates the in-flight scan so its later progress, errors, or results cannot update the new session.
- Keeps image upload disabled until the in-flight OCR operation has actually settled; no scan queue or parallel scan is introduced.


## Version 9.0 — GPU-first OCR with CPU/WASM fallback
- Attempts PP-OCRv6 Tiny inference with WebGPU first.
- If WebGPU is unavailable or initialization fails, prepares CPU/WASM automatically.
- If GPU inference fails or the WebGPU device is lost, disposes the failed GPU engine and reruns the complete bill scan on CPU/WASM.
- Displays the active inference backend (GPU · WebGPU or CPU · WASM) in the OCR engine status card and scan progress.
- Uses one OCR backend at a time; no hybrid or duplicate parallel inference.
- Preserves V12's one-image-at-a-time, mode-switch invalidation, upload lock and session reset behaviour.


## Version 4.1 — OCR validation status and mobile alignment

- Vertically centers the OCR execution-provider dot, label, and tag on mobile.
- Drives the OCR arithmetic banner from live validation results rather than the OCR engine initial arithmetic snapshot.
- Shows an overall pass only when every required check is complete and passing.
- Updates the banner immediately as missing values are entered or mismatches are corrected.
