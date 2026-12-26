import { wasteTypes } from '../config/waste-types.js';
import { binTareGrams } from '../config/bin-types.js';
import { readFile } from 'node:fs/promises';
import pg from 'pg';

export async function migrate(pool) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(74609901)');
    await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (version integer PRIMARY KEY)');
    const { rowCount } = await client.query('SELECT 1 FROM schema_migrations WHERE version = 1');
    if (!rowCount) {
      const sql = await readFile(new URL('../migrations/001_initial.sql', import.meta.url), 'utf8');
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations VALUES (1)');
    }
    const heartbeat = await client.query('SELECT 1 FROM schema_migrations WHERE version = 2');
    if (!heartbeat.rowCount) {
      await client.query(await readFile(new URL('../migrations/002_heartbeat.sql', import.meta.url), 'utf8'));
      await client.query('INSERT INTO schema_migrations VALUES (2)');
    }
    if (!(await client.query('SELECT 1 FROM schema_migrations WHERE version=3')).rowCount) {
      await client.query(await readFile(new URL('../migrations/003_management.sql', import.meta.url), 'utf8'));
      await client.query('INSERT INTO schema_migrations VALUES (3)');
    }
    if (!(await client.query('SELECT 1 FROM schema_migrations WHERE version=4')).rowCount) {
      await client.query(await readFile(new URL('../migrations/004_accounts.sql', import.meta.url), 'utf8'));
      await client.query('INSERT INTO schema_migrations VALUES (4)');
    }
    if (!(await client.query('SELECT 1 FROM schema_migrations WHERE version=5')).rowCount) {
      await client.query(await readFile(new URL('../migrations/005_qr.sql', import.meta.url), 'utf8'));
      await client.query('INSERT INTO schema_migrations VALUES (5)');
    }
    if (!(await client.query('SELECT 1 FROM schema_migrations WHERE version=6')).rowCount) {
      await client.query(await readFile(new URL('../migrations/006_card_management.sql', import.meta.url), 'utf8'));
      await client.query('INSERT INTO schema_migrations VALUES (6)');
    }
    if (!(await client.query('SELECT 1 FROM schema_migrations WHERE version=7')).rowCount) {
      await client.query(await readFile(new URL('../migrations/007_bin_weight.sql', import.meta.url), 'utf8'));
      await client.query('INSERT INTO schema_migrations VALUES (7)');
    }
    if (!(await client.query('SELECT 1 FROM schema_migrations WHERE version=8')).rowCount) {
      await client.query(await readFile(new URL('../migrations/008_bin_catalog.sql', import.meta.url), 'utf8'));
      // Seed only when the catalog is created. Later releases preserve operator edits, including null.
      for (const [type, grams] of Object.entries(binTareGrams)) {
        if (grams !== null && (!Number.isSafeInteger(grams) || grams <= 0 || grams > 2147483647)) {
          throw new Error('Invalid empty-bin weight in grams for ' + type);
        }
        await client.query(`INSERT INTO bin_types(id,tare_g) VALUES ($1,$2)
          ON CONFLICT(id) DO UPDATE SET tare_g=EXCLUDED.tare_g
          WHERE bin_types.tare_g IS DISTINCT FROM EXCLUDED.tare_g`, [type, grams]);
      }
      await client.query('INSERT INTO schema_migrations VALUES (8)');
    }
    if (!(await client.query('SELECT 1 FROM schema_migrations WHERE version=9')).rowCount) {
      await client.query(await readFile(new URL('../migrations/009_waste_types.sql', import.meta.url), 'utf8'));
      await client.query('INSERT INTO schema_migrations VALUES (9)');
    }
    if (!(await client.query('SELECT 1 FROM schema_migrations WHERE version=10')).rowCount) {
      await client.query(await readFile(new URL('../migrations/010_event_corrections.sql', import.meta.url), 'utf8'));
      await client.query('INSERT INTO schema_migrations VALUES (10)');
    }
    if (!(await client.query('SELECT 1 FROM schema_migrations WHERE version=11')).rowCount) {
      await client.query(await readFile(new URL('../migrations/011_classification.sql', import.meta.url), 'utf8'));
      await client.query('INSERT INTO schema_migrations VALUES (11)');
    }
    if (!(await client.query('SELECT 1 FROM schema_migrations WHERE version=12')).rowCount) {
      await client.query(await readFile(new URL('../migrations/012_device_pairing.sql', import.meta.url), 'utf8'));
      await client.query('INSERT INTO schema_migrations VALUES (12)');
    }
    if (!(await client.query('SELECT 1 FROM schema_migrations WHERE version=13')).rowCount) {
      await client.query(await readFile(new URL('../migrations/013_pairing_activation.sql', import.meta.url), 'utf8'));
      await client.query('INSERT INTO schema_migrations VALUES (13)');
    }
    if (!(await client.query('SELECT 1 FROM schema_migrations WHERE version=14')).rowCount) {
      await client.query(await readFile(new URL('../migrations/014_station_directory.sql', import.meta.url), 'utf8'));
      await client.query('INSERT INTO schema_migrations VALUES (14)');
    }
    if (!(await client.query('SELECT 1 FROM schema_migrations WHERE version=15')).rowCount) {
      await client.query(await readFile(new URL('../migrations/015_station_ownership.sql', import.meta.url), 'utf8'));
      await client.query('INSERT INTO schema_migrations VALUES (15)');
    }
    if (!(await client.query('SELECT 1 FROM schema_migrations WHERE version=16')).rowCount) {
      await client.query(await readFile(new URL('../migrations/016_station_memberships.sql', import.meta.url), 'utf8'));
      await client.query('INSERT INTO schema_migrations VALUES (16)');
    }
    if (!(await client.query('SELECT 1 FROM schema_migrations WHERE version=17')).rowCount) {
      await client.query(await readFile(new URL('../migrations/017_bin_specifications.sql', import.meta.url), 'utf8'));
      await client.query('INSERT INTO schema_migrations VALUES (17)');
    }
    if (!(await client.query('SELECT 1 FROM schema_migrations WHERE version=18')).rowCount) {
      await client.query(await readFile(new URL('../migrations/018_pending_cards.sql', import.meta.url), 'utf8'));
      await client.query('INSERT INTO schema_migrations VALUES (18)');
    }
    if (!(await client.query('SELECT 1 FROM schema_migrations WHERE version=19')).rowCount) {
      await client.query(await readFile(new URL('../migrations/019_device_edge_version.sql', import.meta.url), 'utf8'));
      await client.query('INSERT INTO schema_migrations VALUES (19)');
    }
    if (!(await client.query('SELECT 1 FROM schema_migrations WHERE version=20')).rowCount) {
      await client.query(await readFile(new URL('../migrations/020_weighing_event_deletion.sql', import.meta.url), 'utf8'));
      await client.query('INSERT INTO schema_migrations VALUES (20)');
    }
    if (!(await client.query('SELECT 1 FROM schema_migrations WHERE version=21')).rowCount) {
      await client.query(await readFile(new URL('../migrations/021_weighing_export_audit.sql', import.meta.url), 'utf8'));
      await client.query('INSERT INTO schema_migrations VALUES (21)');
    }
    await client.query('INSERT INTO waste_types(id) SELECT unnest($1::text[]) ON CONFLICT DO NOTHING',
      [Object.keys(wasteTypes)]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

if (process.argv[1] && import.meta.url === new URL(process.argv[1], 'file:').href) {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL required');
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  try { await migrate(pool); } finally { await pool.end(); }
}
