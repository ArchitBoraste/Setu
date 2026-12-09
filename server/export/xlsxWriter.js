// Writes records into an .xlsx as they arrive, with exceljs's STREAMING
// WorkbookWriter. Shared by routes/export.js and server/test/xlsxExport.test.js,
// so the test reads back the very file the route would send.
//
// Streaming, not exceljs's ordinary Workbook: that one keeps every row of
// every sheet in memory until it writes the file, which for an organisation's
// whole register is the CSV route's problem all over again. Here each row is
// committed as soon as it is written — turned into XML and passed to the zip
// stream — and the caller paces pages by the socket (see routes/export.js).
//
// Inline strings, not the shared-strings table (useSharedStrings: false):
// shared strings are written once at the END of the file, so every distinct
// answer would be held in memory until then.
//
// Cell types, widths and the Summary's content are decided in xlsxRules.js;
// this file only lays them out.

import ExcelJS from "exceljs";
import { flattenRecord } from "./csvRules.js";
import {
  DATE_TIME_FORMAT,
  columnWidth,
  createSummaryCounter,
  summaryRows,
  xlsxCell,
} from "./xlsxRules.js";

const SUMMARY_STYLE = {
  title: { font: { bold: true, size: 14 } },
  header: { font: { bold: true } },
  total: { font: { bold: true } },
  note: { font: { italic: true } },
};

/**
 * @param {import("node:stream").Writable} stream  where the zip bytes go
 * @param {{ columns, timeZone }} options  columns from csvRules.buildColumns
 * @returns {{ addRecords(records): void, finish(summary): Promise<void>, readonly rowCount: number }}
 */
export function createRecordsWorkbook(stream, { columns, timeZone }) {
  const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({
    stream,
    useStyles: true,
    useSharedStrings: false,
  });
  workbook.creator = "Setu";

  // The header row stays on screen while scrolling a long register.
  const sheet = workbook.addWorksheet("Records", { views: [{ state: "frozen", ySplit: 1 }] });
  // Widths only. A `header` here would make exceljs write its own header row.
  sheet.columns = columns.map((column) => ({ width: columnWidth(column) }));

  const header = sheet.addRow(columns.map((column) => column.header));
  header.font = { bold: true };
  header.commit();

  const counter = createSummaryCounter();
  let rowCount = 0;

  return {
    get rowCount() {
      return rowCount;
    },

    /** Records shaped for csvRules.flattenRecord; each row is committed at once. */
    addRecords(records) {
      for (const record of records) {
        const row = sheet.addRow([]);
        flattenRecord(record, columns, { timeZone }).forEach((value, index) => {
          const { value: cellValue, numFmt } = xlsxCell(columns[index], value);
          if (cellValue === null) return;
          const cell = row.getCell(index + 1);
          cell.value = cellValue;
          if (numFmt) cell.numFmt = numFmt;
        });
        row.commit();
        counter.add(record);
        rowCount += 1;
      }
    },

    /**
     * Closes the Records sheet, writes the Summary and finishes the zip.
     * Resolves once the last byte has been handed to `stream`.
     *
     * @param {{ formType, formTitle, includeDeleted, generatedAt }} summary
     */
    async finish({ formType, formTitle, includeDeleted, generatedAt }) {
      // Known only now: the filter covers the header and every data row.
      sheet.autoFilter = {
        from: { row: 1, column: 1 },
        to: { row: rowCount + 1, column: columns.length },
      };
      sheet.commit();

      const summarySheet = workbook.addWorksheet("Summary");
      summarySheet.columns = [{ width: 30 }, { width: 44 }, { width: 12 }, { width: 12 }, { width: 16 }, { width: 10 }];
      const rows = summaryRows({
        formType,
        formTitle,
        includeDeleted,
        generatedAt,
        timeZone,
        areaRows: counter.rows(),
      });
      for (const { cells, style, numFmt } of rows) {
        const row = summarySheet.addRow([]);
        cells.forEach((value, index) => {
          if (value === null || value === undefined) return;
          const cell = row.getCell(index + 1);
          cell.value = value;
          if (value instanceof Date) cell.numFmt = numFmt ?? DATE_TIME_FORMAT;
        });
        if (style) row.font = SUMMARY_STYLE[style].font;
        row.commit();
      }
      summarySheet.commit();

      await workbook.commit();
    },
  };
}
