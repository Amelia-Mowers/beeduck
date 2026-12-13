// The Node server's database: one SQLite file on disk.
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { type Db, SCHEMA } from './db.ts';

export function openDb(path: string): Db {
  const sqlite = new DatabaseSync(path);
  sqlite.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  sqlite.exec(SCHEMA);
  const prepared = new Map<string, StatementSync>();
  return {
    prepare: (sql) => {
      let statement = prepared.get(sql);
      if (!statement) prepared.set(sql, statement = sqlite.prepare(sql));
      return statement as unknown as ReturnType<Db['prepare']>;
    },
    exec: (sql) => sqlite.exec(sql),
    transaction: (fn) => {
      sqlite.exec('BEGIN IMMEDIATE');
      try {
        const result = fn();
        sqlite.exec('COMMIT');
        return result;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
    close: () => sqlite.close(),
  };
}
