// LiveDashboards export: writes real .xlsx and .pdf files in the browser.
// No libraries, no server round trip: what you see in the grid (filter, sort,
// formats, totals) is what you get in the file.
//
//   LiveExport.xlsx(spec) -> Promise<Blob>
//   LiveExport.pdf(spec)  -> Promise<Blob>
//   LiveExport.download(blob, fileName)
//
// spec = {
//   title, appTitle, sheetName, exportedAt: Date, currencyCode,
//   info:   [[label, value], ...]                 // "Export info" sheet / PDF subtitle
//   tiles:  [{ label, text }]                     // summary tiles
//   columns:[{ label, format, numeric }]          // format: text|number|currency|percent|date|datetime|status|boolean|multiline
//   rows:   [[{ v, t, dot? }, ...], ...]          // v: Excel value (number|string|boolean|null; dates as Excel serials)
//                                                 // t: display text (PDF); dot: { fill, stroke } for status badges
//   totals: null | { label, cells: [null | { v, t, kind, formula }] }   // formula: Excel function number for SUBTOTAL
// }
(() => {
  "use strict";
  // Helvetica glyph widths (1/1000 em) for WinAnsi codes 32-255
  const W_REG = [278,278,355,556,556,889,667,191,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,278,278,584,584,584,556,1015,667,667,722,722,667,611,778,722,278,500,667,556,833,722,778,667,778,722,667,611,722,667,944,667,667,611,278,278,278,469,556,333,556,556,500,556,556,278,556,556,222,222,500,222,833,556,556,556,556,333,500,278,556,500,722,500,500,500,334,260,334,584,761,556,0,222,556,333,1000,556,556,333,1000,667,333,1000,0,611,0,0,222,222,333,333,350,556,1000,333,1000,500,333,944,0,500,667,278,333,556,556,556,556,260,556,333,737,370,556,584,333,737,333,400,584,333,333,333,556,537,278,333,333,365,556,834,834,834,611,667,667,667,667,667,667,1000,722,667,667,667,667,278,278,278,278,722,722,778,778,778,778,778,584,778,722,722,722,722,667,667,611,556,556,556,556,556,556,889,500,556,556,556,556,278,278,278,278,556,556,556,556,556,556,556,584,611,556,556,556,556,500,556,500];
  // Helvetica-Bold glyph widths (1/1000 em) for WinAnsi codes 32-255
  const W_BOLD = [278,333,474,556,556,889,722,238,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,333,333,584,584,584,611,975,722,722,722,722,667,611,778,722,278,556,722,611,833,722,778,667,778,722,667,611,722,667,944,667,667,611,333,278,333,584,556,333,556,611,556,611,556,333,611,611,278,278,556,278,889,611,611,611,611,389,556,333,611,556,778,556,556,500,389,280,389,584,761,556,0,278,556,500,1000,556,556,333,1000,667,333,1000,0,611,0,0,278,278,500,500,350,556,1000,333,1000,556,333,944,0,500,667,278,333,556,556,556,556,280,556,333,737,370,556,584,333,737,333,400,584,333,333,333,611,556,278,333,333,365,556,834,834,834,611,722,722,722,722,722,722,1000,722,667,667,667,667,278,278,278,278,722,722,778,778,778,778,778,584,778,722,722,722,722,667,667,611,556,556,556,556,556,556,889,556,556,556,556,556,278,278,278,278,611,611,611,611,611,611,611,584,611,611,611,611,611,556,611,556];

  // ======================================================================
  // ZIP (for .xlsx). Uses deflate when the browser supports CompressionStream.
  // ======================================================================
  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c >>> 0;
    }
    return t;
  })();
  function crc32(bytes) {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  }
  async function deflateRaw(bytes) {
    if (typeof CompressionStream === "undefined") return null;
    try {
      const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream("deflate-raw"));
      return new Uint8Array(await new Response(stream).arrayBuffer());
    } catch { return null; }
  }
  async function zip(files) {
    const enc = new TextEncoder();
    const now = new Date();
    const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | Math.floor(now.getSeconds() / 2);
    const dosDate = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
    const chunks = [], central = [];
    let offset = 0;
    for (const f of files) {
      const name = enc.encode(f.name);
      const data = typeof f.data === "string" ? enc.encode(f.data) : f.data;
      const crc = crc32(data);
      const deflated = await deflateRaw(data);
      const method = deflated ? 8 : 0;
      const body = deflated || data;

      const local = new DataView(new ArrayBuffer(30));
      local.setUint32(0, 0x04034b50, true); local.setUint16(4, 20, true); local.setUint16(6, 0x0800, true);
      local.setUint16(8, method, true); local.setUint16(10, dosTime, true); local.setUint16(12, dosDate, true);
      local.setUint32(14, crc, true); local.setUint32(18, body.length, true); local.setUint32(22, data.length, true);
      local.setUint16(26, name.length, true); local.setUint16(28, 0, true);
      chunks.push(new Uint8Array(local.buffer), name, body);

      const cen = new DataView(new ArrayBuffer(46));
      cen.setUint32(0, 0x02014b50, true); cen.setUint16(4, 20, true); cen.setUint16(6, 20, true); cen.setUint16(8, 0x0800, true);
      cen.setUint16(10, method, true); cen.setUint16(12, dosTime, true); cen.setUint16(14, dosDate, true);
      cen.setUint32(16, crc, true); cen.setUint32(20, body.length, true); cen.setUint32(24, data.length, true);
      cen.setUint16(28, name.length, true); cen.setUint32(42, offset, true);
      central.push(new Uint8Array(cen.buffer), name);
      offset += 30 + name.length + body.length;
    }
    const cenSize = central.reduce((a, c) => a + c.length, 0);
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
    end.setUint32(12, cenSize, true); end.setUint32(16, offset, true);
    return new Blob([...chunks, ...central, new Uint8Array(end.buffer)],
      { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
  }

  // ======================================================================
  // XLSX
  // ======================================================================
  const xml = s => String(s ?? "")
    .replace(/[^\x09\x0A\x0D\x20-퟿-�\u{10000}-\u{10FFFF}]/gu, "")
    .replace(/[<>&"]/g, c => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" }[c]));
  const colName = i => { let s = ""; i++; while (i) { const m = (i - 1) % 26; s = String.fromCharCode(65 + m) + s; i = Math.floor((i - 1) / 26); } return s; };

  // Cell styles: 0 default, 1 header, then a normal + bold-total pair per kind, then a bold label.
  const KINDS = ["text", "number", "currency", "percent", "date", "datetime", "wrap"];
  const NUMFMT = { text: 0, number: 0, currency: 164, percent: 10, date: 14, datetime: 22, wrap: 0 };
  const styleOf = (kind, total) => 2 + KINDS.indexOf(KINDS.includes(kind) ? kind : "text") * 2 + (total ? 1 : 0);
  const STYLE_BOLD = 2 + KINDS.length * 2;
  const kindOfFormat = f => ({ currency: "currency", percent: "percent", date: "date", datetime: "datetime", multiline: "wrap", number: "number" }[f] || "text");

  function currencyFormat(code) {
    const symbols = { USD: "$", CAD: "$", AUD: "$", EUR: "€", GBP: "£", JPY: "¥", MXN: "$" };
    const sym = symbols[(code || "USD").toUpperCase()];
    return sym ? `"${sym}"#,##0.00;-"${sym}"#,##0.00` : `#,##0.00 "${xml(code)}"`;
  }

  function stylesXml(currencyCode) {
    const xfs = [`<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>`,
      `<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1"/>`];
    for (const k of KINDS) {
      const wrap = k === "wrap" ? ` applyAlignment="1"><alignment wrapText="1" vertical="top"/></xf>` : `/>`;
      xfs.push(`<xf numFmtId="${NUMFMT[k]}" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"${wrap}`);
      xfs.push(`<xf numFmtId="${NUMFMT[k]}" fontId="1" fillId="0" borderId="2" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1"/>`);
    }
    xfs.push(`<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>`);
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<numFmts count="1"><numFmt numFmtId="164" formatCode="${xml(currencyFormat(currencyCode))}"/></numFmts>
<fonts count="2"><font><sz val="11"/><name val="Calibri"/><family val="2"/></font><font><b/><sz val="11"/><name val="Calibri"/><family val="2"/></font></fonts>
<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFE7E6E1"/><bgColor indexed="64"/></patternFill></fill></fills>
<borders count="3"><border><left/><right/><top/><bottom/><diagonal/></border><border><left/><right/><top/><bottom style="thin"><color rgb="FF9A9993"/></bottom><diagonal/></border><border><left/><right/><top style="thin"><color rgb="FF52514E"/></top><bottom/><diagonal/></border></borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="${xfs.length}">${xfs.join("")}</cellXfs>
<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>`;
  }

  function cellXml(ref, value, style, formula) {
    const f = formula ? `<f>${xml(formula)}</f>` : "";
    if (value == null || value === "") return formula ? `<c r="${ref}" s="${style}">${f}</c>` : (style ? `<c r="${ref}" s="${style}"/>` : "");
    if (typeof value === "number" && isFinite(value)) return `<c r="${ref}" s="${style}">${f}<v>${value}</v></c>`;
    if (typeof value === "boolean") return `<c r="${ref}" s="${style}" t="b">${f}<v>${value ? 1 : 0}</v></c>`;
    if (formula) return `<c r="${ref}" s="${style}" t="str">${f}<v>${xml(value)}</v></c>`;
    return `<c r="${ref}" s="${style}" t="inlineStr"><is><t xml:space="preserve">${xml(value)}</t></is></c>`;
  }

  function sheetXml({ rowsXml, widths, freezeHeader, autoFilterRef }) {
    const cols = widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join("");
    const pane = freezeHeader ? `<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="A2" sqref="A2"/>` : "";
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<sheetViews><sheetView workbookViewId="0">${pane}</sheetView></sheetViews>
<sheetFormatPr defaultRowHeight="15"/>
${cols ? `<cols>${cols}</cols>` : ""}
<sheetData>${rowsXml}</sheetData>
${autoFilterRef ? `<autoFilter ref="${autoFilterRef}"/>` : ""}
</worksheet>`;
  }

  const SUBTOTAL_FN = { sum: 109, avg: 101, min: 105, max: 104, count: 103 };

  async function xlsx(spec) {
    const cols = spec.columns;
    const n = spec.rows.length;
    const lastCol = colName(Math.max(0, cols.length - 1));

    // Data sheet: header, rows, optional totals row (SUBTOTAL formulas follow Excel's own filter).
    const out = [];
    out.push(`<row r="1">${cols.map((c, i) => cellXml(`${colName(i)}1`, c.label, 1)).join("")}</row>`);
    spec.rows.forEach((row, r) => {
      const rn = r + 2;
      out.push(`<row r="${rn}">${row.map((cell, i) =>
        cellXml(`${colName(i)}${rn}`, cell?.v, styleOf(kindOfFormat(cols[i].format), false))).join("")}</row>`);
    });
    if (spec.totals && n) {
      const rn = n + 2;
      const cells = spec.totals.cells.map((cell, i) => {
        const ref = `${colName(i)}${rn}`;
        if (!cell) return cellXml(ref, null, styleOf("text", true));
        const formula = cell.formula ? `SUBTOTAL(${cell.formula},${colName(i)}2:${colName(i)}${n + 1})` : null;
        return cellXml(ref, cell.v, styleOf(cell.kind, true), formula);
      });
      const labelAt = spec.totals.cells.findIndex(c => !c);
      if (labelAt >= 0) cells[labelAt] = cellXml(`${colName(labelAt)}${rn}`, spec.totals.label, styleOf("text", true));
      out.push(`<row r="${rn}">${cells.join("")}</row>`);
    }
    const widths = cols.map((c, i) => {
      let len = String(c.label).length;
      for (const row of spec.rows) len = Math.max(len, String(row[i]?.t ?? "").split("\n")[0].length);
      if (spec.totals?.cells[i]) len = Math.max(len, String(spec.totals.cells[i].t ?? "").length);
      return Math.min(c.format === "multiline" ? 60 : 50, Math.max(8, len + 2));
    });
    const dataRef = `A1:${lastCol}${n + 1}`;
    const sheet1 = sheetXml({ rowsXml: out.join(""), widths, freezeHeader: true, autoFilterRef: n ? dataRef : null });

    // Export info sheet: what this file contains.
    const info = [];
    let rn = 0;
    const infoRow = (a, b, bold) => { rn++; info.push(`<row r="${rn}">${cellXml(`A${rn}`, a, STYLE_BOLD)}${cellXml(`B${rn}`, b, bold ? STYLE_BOLD : 0)}</row>`); };
    infoRow(spec.appTitle ? `${spec.appTitle}: ${spec.title}` : spec.title, "", true);
    for (const [k, v] of spec.info) infoRow(k, v);
    if (spec.tiles?.length) { rn++; infoRow("Summary", "", true); for (const t of spec.tiles) infoRow(t.label, t.text); }
    const sheet2 = sheetXml({ rowsXml: info.join(""), widths: [26, 60], freezeHeader: false });

    const sheetName = (spec.sheetName || "Data").replace(/[\[\]:*?\/\\]/g, " ").trim().slice(0, 31) || "Data";
    const quoted = `'${sheetName.replace(/'/g, "''")}'`;
    const filterName = n ? `<definedNames><definedName name="_xlnm._FilterDatabase" localSheetId="0" hidden="1">${xml(quoted)}!$A$1:$${lastCol}$${n + 1}</definedName></definedNames>` : "";

    return zip([
      { name: "[Content_Types].xml", data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
<Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
</Types>` },
      { name: "_rels/.rels", data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
</Relationships>` },
      { name: "docProps/core.xml", data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
<dc:title>${xml(spec.title)}</dc:title><dc:creator>${xml(spec.appTitle || "LiveDashboards")}</dc:creator>
<dcterms:created xsi:type="dcterms:W3CDTF">${(spec.exportedAt || new Date()).toISOString().replace(/\.\d+Z$/, "Z")}</dcterms:created>
</cp:coreProperties>` },
      { name: "xl/workbook.xml", data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<bookViews><workbookView activeTab="0"/></bookViews>
<sheets><sheet name="${xml(sheetName)}" sheetId="1" r:id="rId1"/><sheet name="Export info" sheetId="2" r:id="rId2"/></sheets>
${filterName}
<calcPr calcId="191029" fullCalcOnLoad="1"/>
</workbook>` },
      { name: "xl/_rels/workbook.xml.rels", data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>` },
      { name: "xl/styles.xml", data: stylesXml(spec.currencyCode) },
      { name: "xl/worksheets/sheet1.xml", data: sheet1 },
      { name: "xl/worksheets/sheet2.xml", data: sheet2 },
    ]);
  }

  // ======================================================================
  // PDF (landscape Letter, Helvetica, WinAnsi). Repeats the table header on
  // every page, draws status dots, and numbers the pages.
  // ======================================================================
  const CP1252 = { 0x20AC: 0x80, 0x201A: 0x82, 0x0192: 0x83, 0x201E: 0x84, 0x2026: 0x85, 0x2020: 0x86, 0x2021: 0x87,
    0x02C6: 0x88, 0x2030: 0x89, 0x0160: 0x8A, 0x2039: 0x8B, 0x0152: 0x8C, 0x017D: 0x8E, 0x2018: 0x91, 0x2019: 0x92,
    0x201C: 0x93, 0x201D: 0x94, 0x2022: 0x95, 0x2013: 0x96, 0x2014: 0x97, 0x02DC: 0x98, 0x2122: 0x99, 0x0161: 0x9A,
    0x203A: 0x9B, 0x0153: 0x9C, 0x017E: 0x9E, 0x0178: 0x9F,
    // look-alikes produced by number/date formatting
    0x202F: 0x20, 0x2009: 0x20, 0x2007: 0x20, 0x2011: 0x2D, 0x2212: 0x2D };
  function encode(str) {
    const out = [];
    for (const ch of String(str ?? "")) {
      const c = ch.codePointAt(0);
      if (c === 10 || c === 13 || c === 9) out.push(32);
      else if ((c >= 32 && c <= 126) || (c >= 160 && c <= 255)) out.push(c);
      else out.push(CP1252[c] ?? 63);   // '?' when the character has no WinAnsi equivalent
    }
    return out;
  }
  const widthOf = (bytes, bold, size) => bytes.reduce((a, b) => a + ((bold ? W_BOLD : W_REG)[b - 32] || 556), 0) * size / 1000;
  const hex = bytes => "<" + bytes.map(b => b.toString(16).padStart(2, "0")).join("") + ">";

  function fit(text, width, bold, size) {
    let bytes = encode(text);
    if (widthOf(bytes, bold, size) <= width) return bytes;
    const ell = 0x85, ellW = widthOf([ell], bold, size);
    while (bytes.length && widthOf(bytes, bold, size) + ellW > width) bytes.pop();
    return bytes.length ? [...bytes, ell] : [];
  }
  function wrapLines(text, width, bold, size) {
    const words = String(text).split(/\s+/).filter(Boolean), lines = [];
    let line = "";
    for (const w of words) {
      const next = line ? `${line} ${w}` : w;
      if (line && widthOf(encode(next), bold, size) > width) { lines.push(line); line = w; } else line = next;
    }
    if (line) lines.push(line);
    return lines;
  }
  function rgb(color) {
    const m = /^#?([0-9a-f]{6})$/i.exec(color || "");
    if (!m) return null;
    const v = parseInt(m[1], 16);
    return [(v >> 16) / 255, ((v >> 8) & 255) / 255, (v & 255) / 255].map(x => x.toFixed(3)).join(" ");
  }

  async function pdf(spec) {
    const PW = 792, PH = 612, M = 36, AW = PW - 2 * M;
    const FS = 8.5, PAD = 5, ROW_H = 15, HEAD_H = 18, FOOT_Y = 20;
    const INK = "0.1 0.1 0.1", MUTED = "0.42 0.42 0.4", RULE = "0.75 0.75 0.73", ZEBRA = "0.965 0.965 0.955", HEADFILL = "0.91 0.905 0.88";
    const cols = spec.columns;

    // Column widths: natural content width, then scaled to the page.
    const DOT = 10;
    let widths = cols.map((c, i) => {
      let w = widthOf(encode(c.label), true, FS);
      for (const row of spec.rows) w = Math.max(w, widthOf(encode(row[i]?.t ?? ""), false, FS) + (row[i]?.dot ? DOT : 0));
      if (spec.totals?.cells[i]) w = Math.max(w, widthOf(encode(spec.totals.cells[i].t ?? ""), true, FS));
      return Math.min(260, Math.max(34, w + 2 * PAD));
    });
    const MIN = 34;
    for (let pass = 0; pass < 6; pass++) {
      const total = widths.reduce((a, b) => a + b, 0);
      if (Math.abs(total - AW) < 0.5) break;
      if (total < AW) { widths = widths.map(w => w * AW / total); break; }
      const flexible = widths.filter(w => w > MIN).reduce((a, b) => a + b, 0);
      const excess = total - AW;
      widths = widths.map(w => w > MIN ? Math.max(MIN, w - excess * (w / flexible)) : w);
    }
    const xs = []; widths.reduce((x, w) => { xs.push(x); return x + w; }, M);

    // Header block (first page) – title, info line, summary tiles.
    const headerOps = [];
    let y = PH - M;
    const text = (ops, str, x, yy, size, bold, color = INK) =>
      ops.push(`${color} rg BT /${bold ? "F2" : "F1"} ${size} Tf 1 0 0 1 ${x.toFixed(2)} ${yy.toFixed(2)} Tm ${hex(encode(str))} Tj ET`);
    y -= 16; text(headerOps, spec.title, M, y, 16, true);
    if (spec.appTitle) text(headerOps, spec.appTitle, PW - M - widthOf(encode(spec.appTitle), false, 9), y + 4, 9, false, MUTED);
    const infoLine = spec.info.filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`).join("   ·   ");
    for (const line of wrapLines(infoLine, AW, false, 8.5)) { y -= 13; text(headerOps, line, M, y, 8.5, false, MUTED); }
    if (spec.tiles?.length) {
      const tileLine = spec.tiles.map(t => `${t.label}: ${t.text}`).join("   ·   ");
      y -= 4;
      for (const line of wrapLines(tileLine, AW, false, 9)) { y -= 13; text(headerOps, line, M, y, 9, false, INK); }
    }
    y -= 12;
    const firstTableTop = y;
    const nextTableTop = PH - M - 16;   // later pages: small running title, then the table

    // Paginate rows.
    const bottom = M + 4;
    const pages = [];
    let rows = [...spec.rows.keys()], top = firstTableTop;
    while (true) {
      const fitCount = Math.max(1, Math.floor((top - HEAD_H - bottom) / ROW_H));
      pages.push({ top, rows: rows.splice(0, fitCount) });
      if (!rows.length) break;
      top = nextTableTop;
    }
    // Totals row needs a slot on the last page.
    if (spec.totals && spec.rows.length) {
      const last = pages[pages.length - 1];
      if (last.top - HEAD_H - (last.rows.length + 1) * ROW_H < bottom) pages.push({ top: nextTableTop, rows: [] });
    }

    const contents = pages.map((page, p) => {
      const ops = [];
      if (p === 0) ops.push(...headerOps);
      else text(ops, `${spec.title} (continued)`, M, PH - M - 10, 9, true, MUTED);

      // Table header
      let yy = page.top;
      ops.push(`${HEADFILL} rg ${M} ${(yy - HEAD_H).toFixed(2)} ${AW} ${HEAD_H} re f`);
      cols.forEach((c, i) => {
        const bytes = fit(c.label, widths[i] - 2 * PAD, true, FS);
        const tx = c.numeric ? xs[i] + widths[i] - PAD - widthOf(bytes, true, FS) : xs[i] + PAD;
        ops.push(`0.25 0.25 0.24 rg BT /F2 ${FS} Tf 1 0 0 1 ${tx.toFixed(2)} ${(yy - HEAD_H + 6).toFixed(2)} Tm ${hex(bytes)} Tj ET`);
      });
      yy -= HEAD_H;

      // Rows
      page.rows.forEach((r, k) => {
        const row = spec.rows[r];
        if (r % 2 === 1) ops.push(`${ZEBRA} rg ${M} ${(yy - ROW_H).toFixed(2)} ${AW} ${ROW_H} re f`);
        const base = yy - ROW_H + 4.6;
        row.forEach((cell, i) => {
          if (!cell) return;
          let x = xs[i] + PAD, avail = widths[i] - 2 * PAD;
          if (cell.dot) {
            const cx = x + 3.2, cy = base + 3, rr = 3.2, kk = 0.5523 * rr;
            const circle = `${cx + rr} ${cy} m ${cx + rr} ${cy + kk} ${cx + kk} ${cy + rr} ${cx} ${cy + rr} c ${cx - kk} ${cy + rr} ${cx - rr} ${cy + kk} ${cx - rr} ${cy} c ${cx - rr} ${cy - kk} ${cx - kk} ${cy - rr} ${cx} ${cy - rr} c ${cx + kk} ${cy - rr} ${cx + rr} ${cy - kk} ${cx + rr} ${cy} c`;
            const fill = rgb(cell.dot.fill), stroke = rgb(cell.dot.stroke);
            if (fill) ops.push(`${fill} rg ${circle} f`);
            else if (stroke) ops.push(`${stroke} RG 0.9 w ${circle} S`);
            x += DOT; avail -= DOT;
          }
          const bytes = fit(cell.t ?? "", avail, false, FS);
          if (!bytes.length) return;
          const tx = cols[i].numeric ? xs[i] + widths[i] - PAD - widthOf(bytes, false, FS) : x;
          ops.push(`${INK} rg BT /F1 ${FS} Tf 1 0 0 1 ${tx.toFixed(2)} ${base.toFixed(2)} Tm ${hex(bytes)} Tj ET`);
        });
        yy -= ROW_H;
      });

      // Totals row on the last page
      if (p === pages.length - 1 && spec.totals && spec.rows.length) {
        ops.push(`${RULE} RG 0.8 w ${M} ${yy.toFixed(2)} m ${M + AW} ${yy.toFixed(2)} l S`);
        const base = yy - ROW_H + 4.6;
        const labelAt = spec.totals.cells.findIndex(c => !c);
        // The label may spill into the empty cells to its right (like Excel text overflow).
        let labelWidth = 0;
        for (let i = labelAt; i >= 0 && i < cols.length && !spec.totals.cells[i]; i++) labelWidth += widths[i];
        spec.totals.cells.forEach((cell, i) => {
          const str = cell ? cell.t : i === labelAt ? spec.totals.label : "";
          if (!str) return;
          const bytes = fit(str, (cell ? widths[i] : labelWidth) - 2 * PAD, !!cell, FS);
          const tx = cell && cols[i].numeric ? xs[i] + widths[i] - PAD - widthOf(bytes, true, FS) : xs[i] + PAD;
          ops.push(`${cell ? INK : MUTED} rg BT /${cell ? "F2" : "F1"} ${FS} Tf 1 0 0 1 ${tx.toFixed(2)} ${base.toFixed(2)} Tm ${hex(bytes)} Tj ET`);
        });
      }
      if (!spec.rows.length) text(ops, "No rows to export.", M + PAD, yy - 14, 9, false, MUTED);

      // Footer
      const pageNo = `Page ${p + 1} of ${pages.length}`;
      text(ops, pageNo, PW - M - widthOf(encode(pageNo), false, 8), FOOT_Y, 8, false, MUTED);
      text(ops, spec.footer || "", M, FOOT_Y, 8, false, MUTED);
      return ops.join("\n");
    });

    // Assemble the file (all ASCII, so string length = byte length).
    const objs = [];
    const add = body => { objs.push(body); return objs.length; };
    const catalog = add(null), pagesObj = add(null);
    const f1 = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
    const f2 = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>");
    const utf16hex = s => "<FEFF" + [...String(s)].map(ch => {
      const c = ch.codePointAt(0);
      if (c < 0x10000) return c.toString(16).padStart(4, "0");
      const v = c - 0x10000; return ((0xD800 + (v >> 10)).toString(16) + (0xDC00 + (v & 0x3FF)).toString(16));
    }).join("") + ">";
    const d = spec.exportedAt || new Date(), pad2 = v => String(v).padStart(2, "0");
    const pdfDate = `(D:${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())})`;
    const info = add(`<< /Title ${utf16hex(spec.title)} /Producer ${utf16hex(spec.appTitle || "LiveDashboards")} /CreationDate ${pdfDate} >>`);
    const kids = contents.map(c => {
      const content = add(`<< /Length ${c.length} >>\nstream\n${c}\nendstream`);
      return add(`<< /Type /Page /Parent ${pagesObj} 0 R /MediaBox [0 0 ${PW} ${PH}] /Resources << /Font << /F1 ${f1} 0 R /F2 ${f2} 0 R >> >> /Contents ${content} 0 R >>`);
    });
    objs[catalog - 1] = `<< /Type /Catalog /Pages ${pagesObj} 0 R >>`;
    objs[pagesObj - 1] = `<< /Type /Pages /Kids [${kids.map(k => `${k} 0 R`).join(" ")}] /Count ${kids.length} >>`;

    let out = "%PDF-1.4\n";
    const offsets = objs.map((body, i) => { const at = out.length; out += `${i + 1} 0 obj\n${body}\nendobj\n`; return at; });
    const xref = out.length;
    out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + offsets.map(o => `${String(o).padStart(10, "0")} 00000 n \n`).join("");
    out += `trailer\n<< /Size ${objs.length + 1} /Root ${catalog} 0 R /Info ${info} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    const bytes = new Uint8Array(out.length);
    for (let i = 0; i < out.length; i++) bytes[i] = out.charCodeAt(i);
    return new Blob([bytes], { type: "application/pdf" });
  }

  function download(blob, fileName) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.download = fileName; a.style.display = "none";
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }

  window.LiveExport = { xlsx, pdf, download };
})();
