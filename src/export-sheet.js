import { wasteTypes } from '../config/waste-types.js';
import { zipBuffer } from './zip.js';

// Use the offset saved at weighing time, independently of the server's time zone.
function weighedAt({ weighed_at, weighed_offset_minutes }) {
  const offset = Number.isInteger(weighed_offset_minutes) ? weighed_offset_minutes : 0;
  const local = new Date(weighed_at.getTime() + offset * 60000);
  const time = local.toISOString().slice(0, 19).replace('T', ' ') + ' UTC';
  if (!offset) return time;
  const minutes = Math.abs(offset);
  const pad = n => String(n).padStart(2, '0');
  return time + (offset < 0 ? '-' : '+') + pad(Math.floor(minutes / 60)) + ':' + pad(minutes % 60);
}

function status(row, locale) {
  const en = locale === 'en';
  if (row.classification_state === 'failed') return en ? 'Recognition failed' : '识别失败';
  if (row.classification_state !== 'done') return en ? 'Pending recognition' : '待识别';
  if (!row.bin_type) return en ? 'Review required' : '待确认';
  return en ? 'Recognized' : '已识别';
}

// Keep the order, labels and values identical across both formats. Sum integer
// grams before converting to kg. An unknown weight is distinct from zero.
const columns = [
  ['序号', 'No.', 10, (r, locale, index) => index + 1, 'number'],
  ['称重时间', 'Weighed at', 34, weighedAt],
  ['站点名称', 'Site name', 24, r => r.station_name || r.station_id],
  ['设备名称', 'Device name', 24, r => r.name],
  ['设备编号', 'Device ID', 24, r => r.device_id],
  ['称重人员', 'Weighing operator', 24, r => r.person_name || r.user_id],
  ['桶容量', 'Bin capacity', 18, r => r.bin_type],
  ['垃圾类型', 'Waste type', 22, (r, locale) => wasteTypes[r.waste_type]?.[locale] || r.waste_type],
  ['毛重（kg）', 'Gross (kg)', 16, r => r.weight_g, 'kg'],
  ['皮重（kg）', 'Tare (kg)', 16, r => r.tare_g, 'kg'],
  ['净重（kg）', 'Net (kg)', 16, r => r.net_g, 'kg'],
  ['识别状态', 'Recognition status', 26, status],
  ['记录编号', 'Record ID', 40, r => r.record_id],
  ['图片路径', 'Photo path', 56, r => r.photo_path, 'photo'],
].map(([zh, en, width, read, type = 'text'], i) => ({
  label: locale => locale === 'en' ? en : zh, width, read, type, letter: String.fromCharCode(65 + i),
}));

const kg = grams => (grams / 1000).toFixed(3);

function csvText(value) {
  let text = String(value ?? '');
  // CSV quoting alone does not prevent spreadsheet formula evaluation.
  if (/^(?:[\t\r\n]|\s*[=+\-@＝＋－＠])/u.test(text)) text = "'" + text;
  return /[",\r\n]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
}

export function makeCsv(rows, locale) {
  const lines = [columns.map(col => csvText(col.label(locale))).join(',')];
  rows.forEach((row, index) => {
    lines.push(columns.map(col => {
      const value = col.read(row, locale, index);
      if (value == null) return '';
      return col.type === 'kg' ? kg(value) : csvText(value);
    }).join(','));
  });
  return Buffer.from('\uFEFF' + lines.join('\r\n') + '\r\n');
}

const xml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const main = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const packageRel = 'http://schemas.openxmlformats.org/package/2006/relationships';
const contentType = 'application/vnd.openxmlformats-officedocument.spreadsheetml';

function relationships(items) {
  return xml + `<Relationships xmlns="${packageRel}">` + items.map(([type, path], i) =>
    `<Relationship Id="rId${i + 1}" Type="${rel}/${type}" Target="${path}"${type === 'hyperlink' ? ' TargetMode="External"' : ''}/>`
  ).join('') + '</Relationships>';
}

const types = xml + `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="${contentType}.sheet.main+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="${contentType}.styles+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="${contentType}.worksheet+xml"/>
</Types>`;

const style = { normal: 0, header: 1, weight: 2, total: 3, totalWeight: 4, link: 5 };
const styles = xml + `<styleSheet xmlns="${main}">
  <numFmts count="1"><numFmt numFmtId="164" formatCode="#,##0.000"/></numFmts>
  <fonts count="4">
    <font><sz val="11"/><name val="Calibri"/></font>
    <font><b/><color rgb="FFFFFFFF"/><sz val="11"/><name val="Calibri"/></font>
    <font><b/><color rgb="FF123C42"/><sz val="11"/><name val="Calibri"/></font>
    <font><u/><color rgb="FF1261A4"/><sz val="11"/><name val="Calibri"/></font>
  </fonts>
  <fills count="4">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FF19645F"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFE2F2EE"/></patternFill></fill>
  </fills>
  <borders count="1"><border/></borders>
  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
  <cellXfs count="6">
    <xf xfId="0"/>
    <xf xfId="0" fontId="1" fillId="2" applyFont="1" applyFill="1" applyAlignment="1"><alignment vertical="center"/></xf>
    <xf xfId="0" numFmtId="164" applyNumberFormat="1"/>
    <xf xfId="0" fontId="2" fillId="3" applyFont="1" applyFill="1"/>
    <xf xfId="0" fontId="2" fillId="3" numFmtId="164" applyFont="1" applyFill="1" applyNumberFormat="1"/>
    <xf xfId="0" fontId="3" applyFont="1"/>
  </cellXfs>
  <cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>`;

function textCell(ref, value, format = style.normal) {
  if (value == null) return `<c r="${ref}" s="${format}"/>`;
  // Inline strings keep IDs and user-entered text literal, including leading "=".
  const text = String(value).replace(/[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, '')
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('\r', '&#13;');
  return `<c r="${ref}" s="${format}" t="inlineStr"><is><t xml:space="preserve">${text}</t></is></c>`;
}

function totalCell(col, rows, locale) {
  const last = rows.length + 1;
  const ref = col.letter + (last + 1);
  if (col.letter === 'A') return textCell(ref, locale === 'en' ? 'Total' : '合计', style.total);
  if (col.type !== 'kg') return textCell(ref, null, style.total);
  const grams = rows.map(row => col.read(row)).filter(value => value != null);
  if (!grams.length) return textCell(ref, null, style.total);
  const sum = kg(grams.reduce((total, value) => total + value, 0));
  const range = `${col.letter}2:${col.letter}${last}`;
  const formula = `IF(SUBTOTAL(2,${range}),SUBTOTAL(9,${range}),"")`;
  return `<c r="${ref}" s="${style.totalWeight}"><f>${formula}</f><v>${sum}</v></c>`;
}

export function makeXlsx(rows, locale, linkPhotos = false) {
  const sheetName = locale === 'en' ? 'Weighing history' : '称重历史';
  const workbook = xml + `<workbook xmlns="${main}" xmlns:r="${rel}"><sheets><sheet name="${sheetName}" sheetId="1" r:id="rId1"/></sheets></workbook>`;
  const columnsXml = columns.map(({ width }, i) =>
    `<col min="${i + 1}" max="${i + 1}" width="${width}" customWidth="1"/>`
  ).join('');
  const header = columns.map(col => textCell(col.letter + '1', col.label(locale), style.header)).join('');
  const links = [], targets = [];
  const body = rows.map((row, index) => {
    const cells = columns.map(col => {
      const ref = col.letter + (index + 2);
      const value = col.read(row, locale, index);
      if (col.type === 'number') return `<c r="${ref}"><v>${value}</v></c>`;
      if (col.type === 'kg' && value != null) return `<c r="${ref}" s="${style.weight}"><v>${kg(value)}</v></c>`;
      if (col.type === 'photo' && linkPhotos && /^Photos\/[A-Za-z0-9_-][A-Za-z0-9_.-]*\.jpg$/.test(value)) {
        targets.push(['hyperlink', value]);
        links.push(`<hyperlink ref="${ref}" r:id="rId${targets.length}"/>`);
        return textCell(ref, value, style.link);
      }
      return textCell(ref, value);
    }).join('');
    return `<row r="${index + 2}">${cells}</row>`;
  }).join('');
  const totals = columns.map(col => totalCell(col, rows, locale)).join('');
  const sheet = xml + `<worksheet xmlns="${main}" xmlns:r="${rel}">
    <sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>
    <cols>${columnsXml}</cols>
    <sheetData>
      <row r="1" ht="24" customHeight="1">${header}</row>
      ${body}
      <row r="${rows.length + 2}" ht="20" customHeight="1">${totals}</row>
    </sheetData>
    <autoFilter ref="A1:${columns.at(-1).letter}${rows.length + 1}"/>
    ${links.length ? '<hyperlinks>' + links.join('') + '</hyperlinks>' : ''}
  </worksheet>`;
  const entries = [
    { name: '[Content_Types].xml', data: types },
    { name: '_rels/.rels', data: relationships([['officeDocument', 'xl/workbook.xml']]) },
    { name: 'xl/workbook.xml', data: workbook },
    { name: 'xl/_rels/workbook.xml.rels', data: relationships([['worksheet', 'worksheets/sheet1.xml'], ['styles', 'styles.xml']]) },
    { name: 'xl/styles.xml', data: styles },
    { name: 'xl/worksheets/sheet1.xml', data: sheet },
  ];
  if (targets.length) entries.push({ name: 'xl/worksheets/_rels/sheet1.xml.rels', data: relationships(targets) });
  return zipBuffer(entries);
}
