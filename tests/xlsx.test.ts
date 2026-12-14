import { describe, expect, it } from "vitest";
import { writeFileSync } from "node:fs";
import { buildXlsx } from "@/lib/xlsx";

describe("xlsx writer", () => {
  it("builds a zip with the workbook parts and the cell values", () => {
    const out = buildXlsx([{ name: "الحصيلة", rows: [["الشهر", "المجموع"], ["2026-11", 2696.7]], boldRows: [0] }, { name: "تفاصيل", rows: [["بن", 1381]] }]);
    const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
    expect(dv.getUint32(0, true)).toBe(0x04034b50); // local header
    expect(dv.getUint32(out.length - 22, true)).toBe(0x06054b50); // end of central directory
    expect(dv.getUint16(out.length - 22 + 10, true)).toBe(7); // content types, rels, workbook, wb rels, styles, 2 sheets
    const text = new TextDecoder().decode(out);
    expect(text).toContain("xl/worksheets/sheet2.xml");
    expect(text).toContain("<v>2696.7</v>");
    expect(text).toContain("الحصيلة");
    if (process.env.XLSX_OUT) writeFileSync(process.env.XLSX_OUT, out);
  });
});
