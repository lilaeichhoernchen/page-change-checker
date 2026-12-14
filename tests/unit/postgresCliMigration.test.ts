import { expect, it, vi } from 'vitest';

import { MonitorJournal } from '../../src/monitor/journal.js';
import { openDatabase } from '../../src/storage/db.js';
import { importLegacyCli } from '../../src/tooling/postgresCliMigration.js';

it('plans an atomic legacy CLI import and refuses to discard a notification ledger', async () => {
  const db = openDatabase(':memory:');
  try {
    db.prepare('INSERT INTO urls(id,url) VALUES(?,?)').run(8, 'https://example.test/fixture');
    db.prepare(
      'INSERT INTO watch_targets(id,url_id,css_path,compare_mode,last_content) VALUES(?,?,?,?,?)'
    ).run(41, 8, 'main', 'innerText', 'α original');
    const execute = vi.fn((sql: string) => Promise.resolve(sql));
    await expect(importLegacyCli(db, 'monitor_cli_fixture', execute)).resolves.toEqual({
      urls: 1,
      watch_targets: 1,
      login_checks: 0
    });
    const sql = execute.mock.lastCall?.[0] ?? '';
    expect(sql).toMatch(/^BEGIN;[\s\S]*COMMIT;$/u);
    expect(sql).toContain('CLI destination already exists');
    expect(sql).toContain('setval(pg_get_serial_sequence');
    expect(sql).toContain(Buffer.from('α original').toString('hex'));
    new MonitorJournal(db);
    await expect(importLegacyCli(db, 'monitor_cli_fixture', execute)).rejects.toThrow(
      'notification ledger'
    );
    expect(execute).toHaveBeenCalledTimes(1);
  } finally {
    db.close();
  }
});
