import assert from 'node:assert/strict';
import test from 'node:test';
import { crc32, inflateRawSync } from 'node:zlib';
import { makeCsv, makeXlsx } from '../src/export-sheet.js';

const row = {
  weighed_at: new Date('2026-12-31T22:45:19Z'), weighed_offset_minutes: 480,
  station_name: '南站', station_id: 'site-1', name: '1 号秤', device_id: '001',
  person_name: '王宁', user_id: 'user-1', bin_type: '60L', waste_type: 'plastic',
  weight_g: 14901, tare_g: 930, net_g: 13971, classification_state: 'done',
  record_id: 'event-1', photo_path: 'Photos/001_event-1.jpg',
};
const pending = {
  ...row, weighed_offset_minutes: null, station_name: null, person_name: null,
  bin_type: null, waste_type: null, weight_g: 99, tare_g: null, net_g: null,
  classification_state: 'pending', record_id: 'event-2', photo_path: null,
};

test('CSV includes UTF-8 BOM, matching UTC offsets, rows in order and blank unknown weights', () => {
  const csv = makeCsv([row, pending], 'zh-CN');
  assert.ok(Buffer.isBuffer(csv));
  assert.equal(csv.toString(),
    '\uFEFF序号,称重时间,站点名称,设备名称,设备编号,称重人员,桶容量,垃圾类型,毛重（kg）,皮重（kg）,净重（kg）,识别状态,记录编号,图片路径\r\n' +
    '1,2027-01-01 06:45:19 UTC+08:00,南站,1 号秤,001,王宁,60L,塑料,14.901,0.930,13.971,已识别,event-1,Photos/001_event-1.jpg\r\n' +
    '2,2026-12-31 22:45:19 UTC,site-1,1 号秤,001,user-1,,,0.099,,,待识别,event-2,\r\n');
});

test('CSV escapes quotes, delimiters and line breaks and neutralizes formulas in free text', () => {
  const csv = makeCsv([{
    ...row, station_name: 'A,\r\n"B"', name: '=SUM(1,2)', device_id: '+123',
    person_name: ' @user', record_id: '-abc', weighed_offset_minutes: -210,
    tare_g: 0, net_g: 14901,
  }], 'en').toString();
  assert.match(csv, /Gross \(kg\),Tare \(kg\),Net \(kg\)/);
  assert.ok(csv.endsWith('1,2026-12-31 19:15:19 UTC-03:30,"A,\r\n""B""","\'=SUM(1,2)",\'+123,\' @user,60L,Plastic,14.901,0.000,14.901,Recognized,\'-abc,Photos/001_event-1.jpg\r\n'));
});

// Read the ZIP32 directory and verify each deflated OOXML part without an external dependency.
function parts(xlsx) {
  const end = xlsx.length - 22;
  assert.equal(xlsx.readUInt32LE(end), 0x06054b50);
  const files = new Map();
  let pos = xlsx.readUInt32LE(end + 16);
  while (pos < end) {
    assert.equal(xlsx.readUInt32LE(pos), 0x02014b50);
    assert.equal(xlsx.readUInt16LE(pos + 10), 8);
    const local = xlsx.readUInt32LE(pos + 42);
    assert.equal(xlsx.readUInt32LE(local), 0x04034b50);
    const length = xlsx.readUInt16LE(pos + 28);
    const name = xlsx.toString('utf8', pos + 46, pos + 46 + length);
    const start = local + 30 + xlsx.readUInt16LE(local + 26) + xlsx.readUInt16LE(local + 28);
    const data = inflateRawSync(xlsx.subarray(start, start + xlsx.readUInt32LE(pos + 20)));
    assert.equal(data.length, xlsx.readUInt32LE(pos + 24));
    assert.equal(crc32(data), xlsx.readUInt32LE(pos + 16));
    files.set(name, data.toString());
    pos += 46 + length + xlsx.readUInt16LE(pos + 30) + xlsx.readUInt16LE(pos + 32);
  }
  assert.equal(pos, end);
  assert.equal(files.size, xlsx.readUInt16LE(end + 10));
  return files;
}

const sheetPath = 'xl/worksheets/sheet1.xml';
const linksPath = 'xl/worksheets/_rels/sheet1.xml.rels';

test('XLSX stores literal text, numeric kg, frozen headers, filters and cached subtotals', () => {
  const files = parts(makeXlsx([{ ...row, name: '=1+2<&>\x01' }, pending], 'en'));
  assert.equal(files.size, 6);
  assert.match(files.get('[Content_Types].xml'), /spreadsheetml\.sheet\.main\+xml/);
  assert.match(files.get('xl/workbook.xml'), /Weighing history/);
  assert.match(files.get('xl/styles.xml'), /#,##0\.000/);
  const sheet = files.get(sheetPath);
  assert.match(sheet, /<pane ySplit="1".*state="frozen"/);
  assert.match(sheet, /<autoFilter ref="A1:N3"/);
  assert.match(sheet, /r="D2"[^>]*t="inlineStr"><is><t[^>]*>=1\+2&lt;&amp;&gt;<\/t>/);
  assert.match(sheet, /r="I2"[^>]*><v>14\.901<\/v>/);
  assert.match(sheet, /r="J3"[^>]*\/>/);
  assert.match(sheet, /r="I4"[^>]*><f>[^<]*SUBTOTAL\(9,I2:I3\)[^<]*<\/f><v>15\.000<\/v>/);
  assert.match(sheet, /r="K4"[^>]*><f>[^<]*<\/f><v>13\.971<\/v>/);
  assert.ok(!files.has(linksPath));
  assert.doesNotMatch(sheet, /<hyperlink/);
});

test('XLSX totals distinguish an unknown column from a measured zero', () => {
  const empty = parts(makeXlsx([pending], 'zh-CN')).get(sheetPath);
  assert.match(empty, /合计/);
  assert.match(empty, /r="J3"[^>]*\/><c r="K3"[^>]*\/>/);
  const zero = parts(makeXlsx([{ ...row, tare_g: 0, net_g: row.weight_g }], 'zh-CN')).get(sheetPath);
  assert.match(zero, /r="J2"[^>]*><v>0\.000<\/v>/);
  assert.match(zero, /r="J3"[^>]*><f>[^<]*<\/f><v>0\.000<\/v>/);
});

test('only bundled photos get relative links, with no links to missing or external targets', () => {
  const files = parts(makeXlsx([pending, row, { ...row, photo_path: 'Photos/../file.jpg' }], 'zh-CN', true));
  assert.match(files.get(sheetPath), /<hyperlinks><hyperlink ref="N3" r:id="rId1"\/><\/hyperlinks>/);
  assert.match(files.get(linksPath), /Target="Photos\/001_event-1\.jpg" TargetMode="External"/);
  assert.doesNotMatch(files.get(linksPath), /file\.jpg/);
});
