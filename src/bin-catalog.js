import jpeg from 'jpeg-js';
import { readPost } from './accounts.js';
import { HttpError } from './ingest.js';

const capacity = /^[1-9][0-9]{0,3}L$/;
const imageLimit = 1024 * 1024;
const dimensions = ['length_mm', 'width_mm', 'height_mm'];

export async function manageBinCatalog(pool, req, res, reply, user) {
  if (!user.admin) throw new HttpError(403, 'forbidden');
  if (req.method === 'GET' && req.url === '/manage/bin-types') {
    const { rows } = await pool.query(`SELECT id,tare_g,length_mm,width_mm,height_mm,reference_jpeg IS NOT NULL AS has_image
      FROM bin_types ORDER BY length(id),id`);
    reply(200, { bins: rows });
    return;
  }
  const image = /^\/manage\/bin-types\/([1-9][0-9]{0,3}L)\/image$/.exec(req.url);
  if (req.method === 'GET' && image) {
    const { rows: [row] } = await pool.query('SELECT reference_jpeg FROM bin_types WHERE id=$1', [image[1]]);
    if (!row?.reference_jpeg) throw new HttpError(404, 'image_not_found');
    res.writeHead(200, {'content-type': 'image/jpeg', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff'});
    res.end(row.reference_jpeg);
    return;
  }
  if (req.method !== 'POST' || req.url !== '/manage/bin-types') throw new HttpError(405, 'method');
  const input = await readPost(req, imageLimit * 2);
  const { action, id, tare_g: tare } = input;
  const sizes = dimensions.map(key => input[key]);
  if (!['create', 'update'].includes(action) || typeof id !== 'string' || !capacity.test(id)
      || (tare != null && (!Number.isInteger(tare) || tare <= 0 || tare > 2147483647))
      || !(sizes.every(value => value === null) || sizes.every(value => Number.isInteger(value) && value > 0 && value <= 10000)))
    throw new HttpError(400, 'invalid_input');
  let picture = null;
  if (input.image !== undefined && input.image !== null) {
    if (typeof input.image !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(input.image))
      throw new HttpError(400, 'invalid_image');
    picture = Buffer.from(input.image, 'base64');
    if (picture.length > imageLimit) throw new HttpError(413, 'too_large');
    try {
      jpeg.decode(picture, {maxResolutionInMP: 2, maxMemoryUsageInMB: 32, tolerantDecoding: false});
    } catch {
      throw new HttpError(400, 'invalid_image');
    }
  }
  if (action === 'create') {
    const added = await pool.query(`INSERT INTO bin_types(id,length_mm,width_mm,height_mm,reference_jpeg,tare_g)
      VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`, [id, ...sizes, picture, tare ?? null]);
    if (!added.rowCount) throw new HttpError(409, 'bin_exists');
  } else {
    const saved = await pool.query(`UPDATE bin_types SET length_mm=$2,width_mm=$3,height_mm=$4,
      tare_g=CASE WHEN $8 THEN $7 ELSE tare_g END,
      reference_jpeg=CASE WHEN $6 THEN $5 ELSE reference_jpeg END WHERE id=$1`,
    [id, ...sizes, picture, input.image !== undefined, tare ?? null, tare !== undefined]);
    if (!saved.rowCount) throw new HttpError(404, 'bin_not_found');
  }
  reply(200, {ok:true});
}
