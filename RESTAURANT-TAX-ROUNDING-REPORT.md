# Accountant review: inclusive VAT and EBM rounding

## Purpose and scope

This note tests whether VAT can be extracted from a tax-inclusive gross price
without changing the amount charged or failing the current EBM sales
validation. It is an arithmetic comparison, not tax advice. The examples use
an illustrative 18% rate and whole-RWF gross prices; the actual rate must come
from the product's saved tax class.

Inclusive pricing remains disabled pending accountant and RRA guidance. No
inclusive-price calculation or setting is enabled by this report.

## Current EBM acceptance rule

For each submitted line, the backend expects:

1. `taxable amount` to be the saved line subtotal, after any discount.
2. `tax amount = round-half-up(taxable amount × saved tax rate / 100)` to two
   decimal places.
3. `line total = taxable amount + tax amount`.
4. The invoice-header tax to equal the sum of the transmitted line taxes.

The backend rejects mismatches at line level before header reconciliation.
Therefore, a receipt-level calculation that happens to reconcile cannot repair
a line whose saved tax differs from the EBM calculation.

## Whole-RWF extraction: line versus receipt

For a gross price `G` at 18%, the compared extraction is
`tax = round-half-up(G × 18 / 118)` to whole RWF, then `net = G - tax`.
The “floor” and “half-even” columns show alternate whole-RWF rounding of the
same exact tax. None of these ten exact values is a half tie, so half-even
matches half-up for all ten.

| Gross (RWF) | Half-up tax (RWF) | Floor tax (RWF) | Half-even tax (RWF) | Net after half-up (RWF) | EBM tax on net (RWF) | Difference (RWF) |
|---:|---:|---:|---:|---:|---:|---:|
| 1,001 | 153 | 152 | 153 | 848 | 152.64 | +0.36 |
| 2,500 | 381 | 381 | 381 | 2,119 | 381.42 | -0.42 |
| 8,475 | 1,293 | 1,292 | 1,293 | 7,182 | 1,292.76 | +0.24 |
| 10,000 | 1,525 | 1,525 | 1,525 | 8,475 | 1,525.50 | -0.50 |
| 11,800 | 1,800 | 1,800 | 1,800 | 10,000 | 1,800.00 | 0.00 |
| 1,500 | 229 | 228 | 229 | 1,271 | 228.78 | +0.22 |
| 7,500 | 1,144 | 1,144 | 1,144 | 6,356 | 1,144.08 | -0.08 |
| 12,300 | 1,876 | 1,876 | 1,876 | 10,424 | 1,876.32 | -0.32 |
| 9,999 | 1,525 | 1,525 | 1,525 | 8,474 | 1,525.32 | -0.32 |
| 50,000 | 7,627 | 7,627 | 7,627 | 42,373 | 7,627.14 | -0.14 |

Only 11,800 RWF reconciles under this whole-RWF method. Across the ten
separate lines (gross total 115,075 RWF), line-by-line half-up extraction
sums to 17,553 RWF of tax, while extracting once from the receipt gross gives
17,554 RWF. The EBM tax on the ten whole-RWF net line amounts sums to
17,553.96 RWF; applying EBM's formula to the receipt-level net instead gives
17,553.78 RWF. These are different aggregation results, so receipt-level
rounding must not replace the required line-level checks.

## Two-decimal net back-calculation

A second method keeps the gross fixed, calculates
`net = round-half-up(gross / 1.18)` to two decimals, and sets
`tax = gross - net`. EBM tax is then calculated on that rounded net.

| Gross (RWF) | Net (RWF) | Extracted tax (RWF) | EBM tax on net (RWF) | Line reconciles? |
|---:|---:|---:|---:|:---:|
| 1,001 | 848.31 | 152.69 | 152.70 | No (-0.01) |
| 2,500 | 2,118.64 | 381.36 | 381.36 | Yes |
| 8,475 | 7,182.20 | 1,292.80 | 1,292.80 | Yes |
| 10,000 | 8,474.58 | 1,525.42 | 1,525.42 | Yes |
| 11,800 | 10,000.00 | 1,800.00 | 1,800.00 | Yes |
| 1,500 | 1,271.19 | 228.81 | 228.81 | Yes |
| 7,500 | 6,355.93 | 1,144.07 | 1,144.07 | Yes |
| 12,300 | 10,423.73 | 1,876.27 | 1,876.27 | Yes |
| 9,999 | 8,473.73 | 1,525.27 | 1,525.27 | Yes |
| 50,000 | 42,372.88 | 7,627.12 | 7,627.12 | Yes |

This approach reconciles nine of ten sample lines, but 1,001 RWF still fails
by one cent. Across all ten lines, extracted tax sums to 17,553.81 RWF, while
the sum of EBM-calculated line taxes is 17,553.82 RWF. At receipt level, the
rounded net is 97,521.19 RWF and both the extracted tax and receipt-level EBM
calculation are 17,553.81 RWF. The receipt total therefore reconciles while
one line does not, demonstrating why the line-level acceptance test controls.

## Finding and decision requested

- EBM accepts a line only when its saved tax is the two-decimal, half-up
  calculation on that line's saved taxable amount and the line total equals
  taxable amount plus tax.
- Whole-RWF extraction from gross does not reliably satisfy that rule.
- Two-decimal net back-calculation works for most of these examples but still
  fails on 1,001 RWF; receipt-level agreement alone is insufficient.
- Please confirm the legally approved inclusive-price extraction method,
  permitted decimal precision, and line-versus-receipt rounding treatment
  before enabling inclusive pricing. Until then, retain the current
  exclusive-tax behavior and do not provide an inclusive-price toggle.

## Reproducibility

Each example was calculated with integer arithmetic and round-half-up
division. EBM comparisons use the existing backend rule of rounding tax to
two decimal places with `ROUND_HALF_UP`; they do not call or alter fiscal
submission code.
