# UnitShare — Electricity Bill Splitter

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
