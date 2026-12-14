import { execFile } from 'node:child_process';

import type { JournalSql } from './postgresJournalSql.js';
import type { HistoryConnection } from './runtimeTypes.js';

/** Use native libpq authentication (including pgpass); keep statements and
 * database errors out of command lines and operational logs. */
export function postgresJournalClient(connection: HistoryConnection, readOnly = false): JournalSql {
  const args = [
    '-X',
    '-w',
    '-h',
    connection.host,
    '-p',
    String(connection.port),
    '-U',
    connection.user,
    '-d',
    connection.database,
    '-v',
    'ON_ERROR_STOP=1',
    '-qAt',
    '-f',
    '-'
  ];
  return (sql) =>
    new Promise<string>((resolve, reject) => {
      const processHandle = execFile(
        connection.psqlPath,
        args,
        {
          encoding: 'utf8',
          timeout: 20_000,
          maxBuffer: 16 * 1024 * 1024,
          windowsHide: true,
          env: {
            ...process.env,
            ...(readOnly && {
              PGOPTIONS: `${process.env.PGOPTIONS ?? ''} -c default_transaction_read_only=on`.trim()
            }),
            PGCLIENTENCODING: 'UTF8',
            PGCONNECT_TIMEOUT: String(connection.connectTimeoutSeconds ?? 5)
          }
        },
        (error, stdout) => {
          if (error) reject(new Error('PostgreSQL journal statement failed'));
          else resolve(stdout);
        }
      );
      processHandle.stdin?.on('error', () => {
        reject(new Error('Could not send PostgreSQL journal statement'));
      });
      processHandle.stdin?.end(sql);
    });
}
