require('dotenv').config();
const fs = require('fs');
const path = require('path');

const INTERNAL_DATABASE_FILE = process.env.SQLITE_FILE
  ? path.resolve(process.env.SQLITE_FILE)
  : path.join(__dirname, 'data', 'gestao-igreja.sqlite');

let pgPool = null;
let sqlite = null;
let isInternal = false;

function parseJson(value) {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function normalizeRows(rows) {
  return rows.map((row) => {
    const normalized = { ...row };
    for (const key of Object.keys(normalized)) {
      if (['data', 'permissoes', 'details'].includes(key)) {
        normalized[key] = parseJson(normalized[key]);
      }
    }
    return normalized;
  });
}

function sqliteSql(text) {
  return text
    .replace(/NOW\(\)/gi, "datetime('now')")
    .replace(/::[a-zA-Z_][a-zA-Z0-9_]*(?:\[[\]]*)?/g, '')
    .replace(/\bBTRIM\(([^)]+)\)/gi, "TRIM($1)")
    .replace(/\bsplit_part\(([^,]+),\s*'@',\s*1\)/gi, "substr($1, 1, instr($1, '@') - 1)");
}

function sqliteParams(text, params) {
  const indexes = [...text.matchAll(/\$([0-9]+)/g)].map((match) => Number(match[1]));
  if (indexes.length === 0) return params;
  return indexes.map((index) => params[index - 1]);
}

function initializeInternalSchema(database) {
  database.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS usuarios (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      nome TEXT NOT NULL,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      cargo TEXT,
      role TEXT DEFAULT 'personalizado',
      status TEXT DEFAULT 'ativo',
      permissoes TEXT DEFAULT '["dashboard"]',
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS app_records (
      collection TEXT NOT NULL,
      record_id TEXT NOT NULL,
      data TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      deleted_at TEXT,
      PRIMARY KEY (collection, record_id)
    );
    CREATE TABLE IF NOT EXISTS system_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      actor_id TEXT,
      actor_name TEXT,
      actor_email TEXT,
      actor_role TEXT,
      action TEXT NOT NULL,
      entity TEXT,
      record_id TEXT,
      outcome TEXT NOT NULL DEFAULT 'success',
      summary TEXT NOT NULL,
      request_method TEXT,
      request_path TEXT,
      details TEXT NOT NULL DEFAULT '{}'
    );
    CREATE TABLE IF NOT EXISTS membros (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      record_id TEXT UNIQUE,
      nome TEXT NOT NULL,
      email TEXT,
      telefone TEXT,
      data_nascimento TEXT,
      endereco TEXT,
      cidade TEXT,
      departamento TEXT,
      estado_civil TEXT,
      status TEXT DEFAULT 'ativo',
      data_batismo TEXT,
      cargo TEXT,
      pdf_document TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
  `);
}

async function initialize() {
  if (process.env.DATABASE_URL) {
    const { Pool } = require('pg');
    pgPool = new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: { rejectUnauthorized: false }
    });
    pgPool.on('error', (err) => {
      console.error('Unexpected error on idle client', err);
      process.exit(-1);
    });
    return;
  }

  isInternal = true;
  fs.mkdirSync(path.dirname(INTERNAL_DATABASE_FILE), { recursive: true });
  const Database = require('better-sqlite3');
  sqlite = new Database(INTERNAL_DATABASE_FILE);
  sqlite.pragma('journal_mode = WAL');
  initializeInternalSchema(sqlite);
  sqlite.prepare(`
    INSERT OR IGNORE INTO usuarios
      (nome, email, password_hash, cargo, role, status, permissoes)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    'Administrador Geral',
    'admin@iel.org',
    'admin',
    'Pastor Presidente',
    'admin',
    'ativo',
    JSON.stringify(['dashboard', 'estatisticas', 'membros', 'departamentos', 'conselho', 'secretaria', 'entradas', 'encargos', 'patrimonio', 'projetos', 'igrejas', 'configuracoes'])
  );
}

async function query(text, params = []) {
  if (!pgPool && !sqlite) await initialize();

  if (pgPool) return pgPool.query(text, params);

  const sql = sqliteSql(text).replace(/\$([0-9]+)/g, '?');
  const statementParams = sqliteParams(text, params);
  const normalizedParams = statementParams.map((value) => (
    typeof value === 'object' && value !== null ? JSON.stringify(value) : value
  ));
  const statement = sqlite.prepare(sql);
  const trimmed = sql.trimStart().toUpperCase();

  if (/^(SELECT|WITH|PRAGMA)/.test(trimmed)) {
    return { rows: normalizeRows(statement.all(normalizedParams)) };
  }

  if (/^(INSERT|UPDATE|DELETE)/.test(trimmed)) {
    if (/\bRETURNING\b/i.test(sql)) {
      return { rows: normalizeRows(statement.all(normalizedParams)) };
    }
    const result = statement.run(normalizedParams);
    return { rows: [], rowCount: result.changes, rowsAffected: result.changes };
  }

  if (/^(BEGIN|COMMIT|ROLLBACK)\b/i.test(trimmed)) {
    return { rows: [] };
  }

  sqlite.exec(sql);
  return { rows: [] };
}

const pool = {
  connect: async () => ({
    query,
    release() {}
  })
};

module.exports = {
  isInternal: () => isInternal,
  internalDatabaseFile: INTERNAL_DATABASE_FILE,
  initialize,
  query,
  pool
};
