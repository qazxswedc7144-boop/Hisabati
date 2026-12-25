import { describe, expect, it } from 'vitest';
import {
  calculateInvoice,
  calculateInvoiceLine,
  calculateInvoiceTotals,
  calculateLineGrossAmount,
} from '../services/invoice/invoiceCalculator.service';
import type { InvoiceLine, InvoiceLineInput } from '../../../shared/types/invoice.types';
import type { Money } from '../../../shared/types/money.types';

const money = (amountMinor: number, currency = 'USD'): Money => ({
  amountMinor,
  currency: currency as Money['currency'],
});

const lineInput = (overrides: Partial<InvoiceLineInput> = {}): InvoiceLineInput => ({
  itemName: 'Widget',
  quantity: 2,
  unitPrice: money(1250),
  ...overrides,
});

const calculatedLine = (overrides: Partial<InvoiceLineInput> = {}, index = 0): InvoiceLine =>
  calculateInvoiceLine(lineInput(overrides), index);

describe('Invoice calculator — minor-unit financial invariants', () => {
  describe('calculateLineGrossAmount', () => {
    it('calculates whole quantities exactly', () => {
      expect(calculateLineGrossAmount(lineInput({ quantity: 3, unitPrice: money(125) }))).toEqual(money(375));
    });

    it('calculates fractional quantities using the configured scale', () => {
      expect(calculateLineGrossAmount(lineInput({ quantity: 1.25, unitPrice: money(800) }))).toEqual(money(1000));
      expect(calculateLineGrossAmount(lineInput({ quantity: 0.125, unitPrice: money(8000) }), { quantityScale: 3 })).toEqual(money(1000));
    });

    it.each([
      ['zero-decimal currency', 'YER', 1250],
      ['two-decimal currency', 'USD', 1250],
      ['three-decimal currency', 'KWD', 1250],
    ] as const)('preserves minor-unit integers for %s', (_label, currency, amountMinor) => {
      expect(calculateLineGrossAmount(lineInput({ quantity: 1, unitPrice: money(amountMinor, currency) }))).toEqual(money(amountMinor, currency));
    });

    it('rounds a half minor unit to the nearest integer minor unit', () => {
      expect(calculateLineGrossAmount(lineInput({ quantity: 0.5, unitPrice: money(1) }))).toEqual(money(1));
    });

    it('supports zero monetary values', () => {
      expect(calculateLineGrossAmount(lineInput({ quantity: 5, unitPrice: money(0) }))).toEqual(money(0));
    });

    it.each([-1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])('rejects invalid quantity %s', (quantity) => {
      expect(() => calculateLineGrossAmount(lineInput({ quantity }))).toThrow();
    });

    it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])('rejects invalid quantityScale %s', (quantityScale) => {
      expect(() => calculateLineGrossAmount(lineInput(), { quantityScale })).toThrow();
    });

    it('rejects unsafe unit-price minor units', () => {
      expect(() => calculateLineGrossAmount(lineInput({ unitPrice: money(Number.MAX_SAFE_INTEGER + 1) }))).toThrow(/safe integer/i);
    });

    it('rejects a gross amount that exceeds MAX_SAFE_INTEGER', () => {
      expect(() => calculateLineGrossAmount(lineInput({ quantity: 2, unitPrice: money(Number.MAX_SAFE_INTEGER) }))).toThrow(/safe integer/i);
    });
  });

  describe('calculateInvoiceLine', () => {
    it('calculates net amount with a discount and tax', () => {
      const result = calculateInvoiceLine(lineInput({
        quantity: 2,
        unitPrice: money(1000),
        discount: money(250),
        tax: money(75),
      }));
      expect(result.grossAmount).toEqual(money(2000));
      expect(result.discount).toEqual(money(250));
      expect(result.tax).toEqual(money(75));
      expect(result.netAmount).toEqual(money(1825));
    });

    it('uses zero discount and tax defaults and trims the item name', () => {
      const result = calculateInvoiceLine(lineInput({ itemName: '  Service  ' }));
      expect(result.itemName).toBe('Service');
      expect(result.discount).toEqual(money(0));
      expect(result.tax).toEqual(money(0));
      expect(result.netAmount).toEqual(money(2500));
    });

    it('preserves an explicit line id and optional metadata', () => {
      const result = calculateInvoiceLine(lineInput({ id: 'custom-line', batchNumber: 'B-1', expiryDate: '2027-01-01', note: 'memo' }), 4);
      expect(result.id).toBe('custom-line');
      expect(result.batchNumber).toBe('B-1');
      expect(result.expiryDate).toBe('2027-01-01');
      expect(result.note).toBe('memo');
    });

    it.each(['', '   '])('rejects an empty item name: %s', (itemName) => {
      expect(() => calculateInvoiceLine(lineInput({ itemName }))).toThrow(/itemName is required/i);
    });

    it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])('rejects invalid invoice quantity %s', (quantity) => {
      expect(() => calculateInvoiceLine(lineInput({ quantity }))).toThrow(/quantity/i);
    });

    it('rejects negative unit prices through the non-negative net invariant', () => {
      expect(() => calculateInvoiceLine(lineInput({ unitPrice: money(-1) }))).toThrow(/net amount cannot be negative/i);
    });

    it('rejects negative discounts and taxes', () => {
      expect(() => calculateInvoiceLine(lineInput({ discount: money(-1) }))).toThrow(/discount cannot be negative/i);
      expect(() => calculateInvoiceLine(lineInput({ tax: money(-1) }))).toThrow(/tax cannot be negative/i);
    });

    it('rejects discounts larger than gross amount', () => {
      expect(() => calculateInvoiceLine(lineInput({ discount: money(2501) }))).toThrow(/discount cannot exceed gross amount/i);
    });

    it('rejects mixed currencies in discount and tax', () => {
      expect(() => calculateInvoiceLine(lineInput({ discount: money(1, 'YER') }))).toThrow(/Currency mismatch/i);
      expect(() => calculateInvoiceLine(lineInput({ tax: money(1, 'KWD') }))).toThrow(/Currency mismatch/i);
    });

    it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])('rejects invalid unit-price minor value %s', (amountMinor) => {
      expect(() => calculateInvoiceLine(lineInput({ unitPrice: money(amountMinor) }))).toThrow(/safe integer/i);
    });

    it('rejects net totals exceeding MAX_SAFE_INTEGER', () => {
      expect(() => calculateInvoiceLine(lineInput({
        quantity: 1,
        unitPrice: money(Number.MAX_SAFE_INTEGER),
        tax: money(1),
      }))).toThrow(/safe integer/i);
    });
  });

  describe('calculateInvoiceTotals', () => {
    it('aggregates gross, discount, taxable, tax, and grand totals', () => {
      const lines = [
        calculatedLine({ quantity: 2, unitPrice: money(1000), discount: money(100), tax: money(50) }),
        calculatedLine({ quantity: 1, unitPrice: money(500), discount: money(0), tax: money(25) }, 1),
      ];
      expect(calculateInvoiceTotals(lines, 'USD')).toEqual({
        grossAmount: money(2500),
        discount: money(100),
        taxableAmount: money(2400),
        tax: money(75),
        grandTotal: money(2475),
      });
    });

    it('returns zero totals for an empty line collection', () => {
      expect(calculateInvoiceTotals([], 'USD')).toEqual({
        grossAmount: money(0),
        discount: money(0),
        taxableAmount: money(0),
        tax: money(0),
        grandTotal: money(0),
      });
    });

    it('rejects line currencies that differ from invoice currency', () => {
      expect(() => calculateInvoiceTotals([calculatedLine({ unitPrice: money(100, 'YER') })], 'USD')).toThrow(/currency mismatch/i);
    });

    it('rejects non-safe line amounts including NaN and Infinity', () => {
      const invalidLine = {
        ...calculatedLine(),
        grossAmount: money(Number.NaN),
      } as InvoiceLine;
      expect(() => calculateInvoiceTotals([invalidLine], 'USD')).toThrow(/safe integer/i);

      const infiniteLine = {
        ...calculatedLine(),
        netAmount: money(Number.POSITIVE_INFINITY),
      } as InvoiceLine;
      expect(() => calculateInvoiceTotals([infiniteLine], 'USD')).toThrow(/safe integer/i);
    });

    it('rejects aggregate totals that exceed MAX_SAFE_INTEGER', () => {
      const largeLine = calculatedLine({ quantity: 1, unitPrice: money(Number.MAX_SAFE_INTEGER) });
      expect(() => calculateInvoiceTotals([largeLine, largeLine], 'USD')).toThrow(/safe integer/i);
    });
  });

  describe('calculateInvoice', () => {
    it('calculates all invoice lines and invoice totals together', () => {
      const result = calculateInvoice([
        lineInput({ quantity: 2, unitPrice: money(1000), discount: money(100), tax: money(50) }),
        lineInput({ itemName: 'Second', quantity: 1, unitPrice: money(500), tax: money(25) }),
      ], 'USD');
      expect(result.lines).toHaveLength(2);
      expect(result.totals.grandTotal).toEqual(money(2475));
      expect(result.totals.taxableAmount).toEqual(money(2400));
    });

    it('rejects an empty invoice', () => {
      expect(() => calculateInvoice([], 'USD')).toThrow(/at least one line/i);
    });

    it('rejects a line whose currency differs from invoice currency', () => {
      expect(() => calculateInvoice([lineInput({ unitPrice: money(100, 'KWD') })], 'USD')).toThrow(/currency mismatch/i);
    });
  });
});
