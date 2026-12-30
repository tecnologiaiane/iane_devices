import { OCS_DETAIL_SECTIONS, type OcsComputerDetail, type OcsRecord, type PreventiveMaintenance, type ComputerRemoteAccess } from './src/types/ocs';
import { normalizeRustDeskId, ocsTelemetry } from './src/config/ocsTelemetry';
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import express, { Request, Response, NextFunction } from 'express';
import path from 'path';
import { isIP } from 'node:net';
import { fileURLToPath } from 'url';
import { hkdfSync, randomBytes, createCipheriv, createDecipheriv, createHash } from 'crypto';
import pg from 'pg';
import dotenv from 'dotenv';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { promises as fs } from 'fs';
import { requestTicketProgress, ticketPortalLink, TicketSyncError, type TicketOpening } from './src/lib/equipmentRequests';
import type { RequestIntegration, RequestRecord } from './src/types';
import { canViewAllRequests, canCreateRequests, canReadRequests, canDecideLegacyRequests, isLegacyRequest } from './src/config/requestAccess';
import { maskDeliveryCpf, parseDeliveryCpf, validateDeliveryFields } from './src/config/requestDelivery';
import { decrypt, isEncrypted } from './src/utils/crypto';
import { SHARED_READ_PERMISSIONS } from './src/config/moduleAccess';
import { USER_ROLES, parseUserRole, isPrivilegedUserRole } from './src/config/userRoles';

dotenv.config();

// DATE -> 'YYYY-MM-DD' (evita deslocamento de fuso) e NUMERIC -> number (o front-end espera números)
pg.types.setTypeParser(1082, (v: string) => v);
pg.types.setTypeParser(1700, (v: string) => parseFloat(v));

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = parseInt(process.env.PORT || '3000', 10);
const isProduction = process.env.NODE_ENV === 'production';
// Segredo JWT: obrigatório e estável em produção. Sem a variável, geramos um segredo aleatório
// (nunca um valor público conhecido). Sessões são invalidadas a cada reinício, então configure JWT_SECRET.
const JWT_SECRET = process.env.JWT_SECRET || randomBytes(48).toString('hex');
if (!process.env.JWT_SECRET) {
  console.warn(
    isProduction
      ? '⚠️ [SEGURANÇA] JWT_SECRET não definido. Gerando segredo efêmero: usuários precisarão entrar novamente após cada reinício. Defina JWT_SECRET no ambiente.'
      : '⚠️ [SEGURANÇA] JWT_SECRET não definido. Usando segredo temporário apenas para desenvolvimento.'
  );
}
// Por padrão o servidor NÃO finge que gravou quando o PostgreSQL está fora do ar (responde 503).
// Para desenvolvimento sem banco, defina ALLOW_MEMORY_FALLBACK=true.
const ALLOW_MEMORY_FALLBACK = process.env.ALLOW_MEMORY_FALLBACK === 'true';
const EFFECTIVE_JWT_SECRET = JWT_SECRET;
// Validade do token de sessão (configurável). Padrão: 12h em vez dos 7 dias anteriores.
const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || '12h';

// ----------------------------------------------------------------------------
// Validação de força de senha (LGPD - medida de segurança técnica)
// ----------------------------------------------------------------------------
function validatePasswordStrength(password: string): { ok: boolean; message?: string } {
	const trimmed = String(password || '').trim();
	if (trimmed.length < 12) {
		return { ok: false, message: 'A senha deve ter no mínimo 12 caracteres.' };
	}
	if (!/[A-Z]/.test(trimmed)) {
		return { ok: false, message: 'A senha deve conter pelo menos uma letra maiúscula.' };
	}
	if (!/[a-z]/.test(trimmed)) {
		return { ok: false, message: 'A senha deve conter pelo menos uma letra minúscula.' };
	}
	if (!/[0-9]/.test(trimmed)) {
		return { ok: false, message: 'A senha deve conter pelo menos um número.' };
	}
	if (!/[^A-Za-z0-9]/.test(trimmed)) {
		return { ok: false, message: 'A senha deve conter pelo menos um caractere especial (!@#$%^&* etc.).' };
	}
	return { ok: true };
}

app.disable('x-powered-by');
app.set('trust proxy', 1);

// Limite padrão de JSON: 50 MB para a maioria das rotas.
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

// Limite maior apenas para rotas que recebem PDF em base64 (termos).
const jsonParserLarge = express.json({ limit: '50mb' });
const urlencodedParserLarge = express.urlencoded({ extended: true, limit: '50mb' });

// ----------------------------------------------------------------------------
// Security headers (equivalente a helmet com CSP restritiva)
// ----------------------------------------------------------------------------
const CSP = [
  "default-src 'self'",
  // Em desenvolvimento o Vite injeta o preamble do React Refresh inline e
  // abre um WebSocket de HMR; em produção a política permanece restritiva.
  isProduction
    ? "script-src 'self'"
    : "script-src 'self' 'unsafe-inline' 'unsafe-eval'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "img-src 'self' data: blob:",
  isProduction
    ? "connect-src 'self' https://fonts.googleapis.com"
    : "connect-src 'self' ws: wss: https://fonts.googleapis.com",
  "font-src 'self' data: https://fonts.gstatic.com",
  "object-src 'self'",
  "frame-src 'self' blob:",
  "base-uri 'self'",
  "frame-ancestors 'none'",
  "form-action 'self'",
].join('; ');

app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Content-Security-Policy', CSP);
  next();
});

// Serve assets públicos (ex.: logo.png) acessíveis em /logo.png
app.use(express.static(path.join(__dirname, 'public')));

// ----------------------------------------------------------------------------
// Rate limiting em memória (por IP e por usuário) para /api/auth/login
// Bloqueio temporário após 5 falhas consecutivas (janela de 15 minutos).
// ----------------------------------------------------------------------------
const LOGIN_FAIL_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILS = 5;
const LOGIN_BLOCK_MS = 15 * 60 * 1000;

type LoginFailRecord = { count: number; firstFail: number; blockedUntil: number };
const loginFailsByIp = new Map<string, LoginFailRecord>();
const loginFailsByUser = new Map<string, LoginFailRecord>();

function loginFailKey(ip: string, user?: string) {
  return user ? `${ip}:::${user}` : ip;
}

function registerLoginFail(ip: string, user?: string): { blocked: boolean; remainingMs: number } {
  const key = loginFailKey(ip, user);
  const now = Date.now();
  let rec = loginFailsByIp.get(key);
  if (!rec || now > rec.blockedUntil) {
    rec = { count: 0, firstFail: now, blockedUntil: 0 };
  }
  rec.count += 1;
  if (rec.count >= LOGIN_MAX_FAILS) {
    rec.blockedUntil = now + LOGIN_BLOCK_MS;
  }
  loginFailsByIp.set(key, rec);
  return { blocked: now < rec.blockedUntil, remainingMs: Math.max(0, rec.blockedUntil - now) };
}

function clearLoginFails(ip: string, user?: string) {
  const key = loginFailKey(ip, user);
  loginFailsByIp.delete(key);
}

function isLoginBlocked(ip: string, user?: string): { blocked: boolean; remainingMs: number } {
  const key = loginFailKey(ip, user);
  const rec = loginFailsByIp.get(key);
  if (!rec) return { blocked: false, remainingMs: 0 };
  const now = Date.now();
  if (now > rec.blockedUntil) return { blocked: false, remainingMs: 0 };
  return { blocked: true, remainingMs: rec.blockedUntil - now };
}

function clientIp(req: Request): string {
  return (req.ip || req.socket?.remoteAddress || 'unknown').replace(/^::ffff:/, '');
}

// ----------------------------------------------------------------------------
// Error handler global: nunca devolve err.message ao cliente.
// Loga no servidor e responde mensagem genérica com id de correlação.
// ----------------------------------------------------------------------------
function correlationId(): string {
  return randomBytes(8).toString('hex');
}

function isRequestSubmission(req: Request): boolean {
  return req.method === 'POST' && /^\/api\/requests\/?$/i.test(req.path);
}

app.use((err: any, req: Request, res: Response, _next: NextFunction) => {
  const cid = correlationId();
  const status = err?.status || err?.statusCode || 500;
  const sensitive = isRequestSubmission(req);
  console.error(`❌ [CORRELATION_ID=${cid}] ${sensitive ? 'Falha ao processar solicitação, HTTP ' + status : err?.stack || err?.message || String(err)}`);
  res.status(status).json({
    success: false,
    message: status === 500 ? 'Erro interno do servidor.' : (!sensitive && err?.message) || 'Erro ao processar a requisição.',
    correlationId: cid,
  });
});

// ----------------------------------------------------------------------------
// Configuração do Pool de Conexões PostgreSQL & Migrações Automáticas
// ----------------------------------------------------------------------------
const { Pool } = pg;
const databaseUrl = process.env.DATABASE_URL;

// ----------------------------------------------------------------------------
// Rotina de backup do PostgreSQL (arquivos JSON no servidor)
// ----------------------------------------------------------------------------
const BACKUP_DIR = process.env.BACKUP_DIR || path.resolve(__dirname, 'backups');
const BACKUP_INTERVAL_HOURS = Math.max(
  1,
  Number.parseInt(process.env.BACKUP_INTERVAL_HOURS || '24', 10) || 24
);
const BACKUP_RETENTION = Math.max(
  1,
  Number.parseInt(process.env.BACKUP_RETENTION || '14', 10) || 14
);
const BACKUP_TABLES = [
  'collaborators',
  'phone_lines',
  'devices',
  'movements',
  'movement_requests',
  'terms_documents',
  'system_users',
  'audit_logs',
  'computer_maintenances',
  'computer_remote_access',
] as const;

type BackupOrigin = 'manual' | 'scheduled';

interface BackupFileInfo {
  fileName: string;
  createdAt: string;
  size: number;
  origin: BackupOrigin | string;
}

let backupInProgress = false;
let backupSchedulerStarted = false;
let backupTimer: NodeJS.Timeout | null = null;

let pool: pg.Pool | null = null;
let isDbConnected = false;

// Fallback in-memory store para contingência caso o banco Postgres esteja inicializando
const memoryStore = {
  users: [] as any[],
  devices: [] as any[],
  lines: [] as any[],
  collaborators: [] as any[],
  movements: [] as any[],
  terms: [] as any[],
  auditLogs: [] as any[],
  requests: [] as any[],
  computerMaintenances: [] as (PreventiveMaintenance & {sourceKey: string})[],
  computerRemoteAccess: [] as (ComputerRemoteAccess & {sourceKey: string; computerId: string})[],
  catalogs: null as Record<string, Array<{ id: string; name: string }>> | null,
};

async function autoMigrateDatabase(client: pg.PoolClient) {
  try {
    // Extensões
    await client.query(`CREATE EXTENSION IF NOT EXISTS "uuid-ossp";`);

    // 1. Tabela de Colaboradores
    await client.query(`
      CREATE TABLE IF NOT EXISTS collaborators (
        id VARCHAR(50) PRIMARY KEY,
        name VARCHAR(150) NOT NULL,
        registration_id VARCHAR(50) UNIQUE,
        department VARCHAR(100) DEFAULT 'Geral',
        role VARCHAR(100) DEFAULT 'Colaborador',
        email VARCHAR(150),
        phone VARCHAR(30),
        active BOOLEAN DEFAULT TRUE,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // 2. Tabela de Linhas Telefônicas
    await client.query(`
      CREATE TABLE IF NOT EXISTS phone_lines (
        id VARCHAR(50) PRIMARY KEY,
        phone_number VARCHAR(30) UNIQUE NOT NULL,
        operator VARCHAR(50) NOT NULL DEFAULT 'Vivo',
        account_number VARCHAR(50),
        plan_name VARCHAR(100) DEFAULT 'Corporativo',
        monthly_cost NUMERIC(10, 2) DEFAULT 0.00,
        status VARCHAR(50) NOT NULL DEFAULT 'Disponível',
        current_device_id VARCHAR(50),
        current_collaborator_id VARCHAR(50),
        notes TEXT,
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // 3. Tabela de Dispositivos Móveis
    await client.query(`
      CREATE TABLE IF NOT EXISTS devices (
        id VARCHAR(50) PRIMARY KEY,
        tag VARCHAR(50) UNIQUE NOT NULL,
        brand VARCHAR(50) NOT NULL DEFAULT 'Samsung',
        model VARCHAR(100) NOT NULL,
        imei_1 VARCHAR(25) UNIQUE NOT NULL,
        imei_2 VARCHAR(25),
        serial_number VARCHAR(80),
        purchase_value NUMERIC(10, 2) DEFAULT 0.00,
        purchase_date DATE,
        condition VARCHAR(50) NOT NULL DEFAULT 'Novo',
        status VARCHAR(50) NOT NULL DEFAULT 'Disponível',
        current_collaborator_id VARCHAR(50),
        current_line_id VARCHAR(50),
        stock_custody_notes TEXT,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // 4. Tabela de Movimentações Patrimoniais
    await client.query(`
      CREATE TABLE IF NOT EXISTS movements (
        id VARCHAR(50) PRIMARY KEY,
        batch_operation_id VARCHAR(50),
        flow_type VARCHAR(50) NOT NULL,
        device_id VARCHAR(50) NOT NULL,
        device_tag VARCHAR(50),
        device_model VARCHAR(100),
        device_imei VARCHAR(25),
        origin_collaborator_id VARCHAR(50),
        origin_collaborator_name VARCHAR(150),
        destination_collaborator_id VARCHAR(50),
        destination_collaborator_name VARCHAR(150),
        movement_type VARCHAR(50) NOT NULL,
        movement_date DATE NOT NULL,
        operator_name VARCHAR(100) NOT NULL,
        condition_at_movement VARCHAR(50),
        accessories_returned TEXT[],
        reason TEXT,
        document_term_id VARCHAR(50),
        stock_transit BOOLEAN DEFAULT FALSE,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // 5. Tabela de Termos
    await client.query(`
      CREATE TABLE IF NOT EXISTS terms_documents (
        id VARCHAR(50) PRIMARY KEY,
        term_number VARCHAR(50) UNIQUE NOT NULL,
        type VARCHAR(50) NOT NULL,
        collaborator_id VARCHAR(50),
        collaborator_name VARCHAR(150),
        device_id VARCHAR(50),
        device_tag VARCHAR(50),
        device_model VARCHAR(100),
        phone_line_number VARCHAR(30),
        generation_date DATE NOT NULL,
        signed_status VARCHAR(50) DEFAULT 'Pendente',
        file_name VARCHAR(255),
        notes TEXT,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // 6. Tabela de Usuários com RBAC
    await client.query(`
      CREATE TABLE IF NOT EXISTS system_users (
        id VARCHAR(50) PRIMARY KEY,
        username VARCHAR(100) UNIQUE NOT NULL,
        password_hash VARCHAR(255) NOT NULL,
        full_name VARCHAR(150) NOT NULL,
        email VARCHAR(150),
        role VARCHAR(50) DEFAULT 'admin',
        permissions TEXT[] DEFAULT ARRAY['all']::TEXT[],
        active BOOLEAN DEFAULT TRUE,
        token_version INTEGER NOT NULL DEFAULT 0,
        must_change_password BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
    `);
    // Compatibilidade com bancos criados antes da revogação de sessão
    await client.query(
      `ALTER TABLE system_users ADD COLUMN IF NOT EXISTS token_version INTEGER NOT NULL DEFAULT 0;`
    );
    await client.query(
      `ALTER TABLE system_users ADD COLUMN IF NOT EXISTS must_change_password BOOLEAN NOT NULL DEFAULT FALSE;`
    );

    // 7. Tabela de Auditoria
    await client.query(`
      CREATE TABLE IF NOT EXISTS audit_logs (
        id VARCHAR(50) PRIMARY KEY,
        action VARCHAR(100) NOT NULL,
        entity_type VARCHAR(50) NOT NULL,
        entity_id VARCHAR(50),
        entity_label VARCHAR(150),
        details TEXT,
        user_name VARCHAR(150),
        timestamp TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // 8. Solicitações: dados separados de movimentações para não executar fluxos patrimoniais.
    await client.query(`
      CREATE TABLE IF NOT EXISTS movement_requests (
        id VARCHAR(80) PRIMARY KEY,
        request_type VARCHAR(50) NOT NULL,
        created_by_id VARCHAR(50) NOT NULL,
        requester_name VARCHAR(150) NOT NULL,
        created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
        data JSONB NOT NULL DEFAULT '{}'::jsonb,
        status VARCHAR(50),
        decided_by_id VARCHAR(50),
        decided_by_name VARCHAR(150),
        decided_at TIMESTAMP WITH TIME ZONE,
        rejection_reason TEXT,
        movement_ids TEXT[]
      );
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS system_catalogs (
        id VARCHAR(30) PRIMARY KEY,
        catalogs JSONB NOT NULL DEFAULT '{}'::jsonb,
        updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS computer_maintenances (
        id VARCHAR(50) PRIMARY KEY,
        source_key VARCHAR(64) NOT NULL,
        computer_id VARCHAR(50) NOT NULL,
        performed_on DATE NOT NULL,
        technician VARCHAR(150) NOT NULL CHECK (length(trim(technician)) > 0),
        service TEXT NOT NULL CHECK (length(trim(service)) BETWEEN 1 AND 5000),
        next_maintenance_on DATE NOT NULL CHECK (next_maintenance_on >= performed_on),
        created_by VARCHAR(150) NOT NULL,
        created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS computer_maintenances_computer_date_idx
        ON computer_maintenances (source_key, computer_id, performed_on DESC, created_at DESC);
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS public.computer_remote_access (
        id VARCHAR(64) PRIMARY KEY,
        source_key VARCHAR(64) NOT NULL,
        computer_id VARCHAR(50) NOT NULL,
        rustdesk_id VARCHAR(64) NOT NULL,
        updated_by VARCHAR(150) NOT NULL,
        updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE (source_key, computer_id)
      );
    `);
    // Estas tabelas são criadas pela migração. Concede acesso ao papel real do runtime.
    if (pool) {
      const {rows} = await pool.query<{role: string}>('SELECT current_user AS role');
      const appRole = rows[0].role.replace(/"/g, '""');
      await client.query(`GRANT SELECT, INSERT ON TABLE public.computer_maintenances TO "${appRole}"`);
      await client.query(`GRANT SELECT, INSERT, UPDATE ON TABLE public.computer_remote_access TO "${appRole}"`);
      await client.query(`GRANT SELECT, INSERT, UPDATE ON TABLE public.movement_requests TO "${appRole}"`);
      await client.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.system_catalogs TO "${appRole}"`);
    }
    const requestDecisionColumns = [
      `ALTER TABLE movement_requests ADD COLUMN IF NOT EXISTS status VARCHAR(50)`,
      `ALTER TABLE movement_requests ADD COLUMN IF NOT EXISTS decided_by_id VARCHAR(50)`,
      `ALTER TABLE movement_requests ADD COLUMN IF NOT EXISTS decided_by_name VARCHAR(150)`,
      `ALTER TABLE movement_requests ADD COLUMN IF NOT EXISTS decided_at TIMESTAMP WITH TIME ZONE`,
      `ALTER TABLE movement_requests ADD COLUMN IF NOT EXISTS rejection_reason TEXT`,
      `ALTER TABLE movement_requests ADD COLUMN IF NOT EXISTS movement_ids TEXT[]`,
    ];
    for (const stmt of requestDecisionColumns) await client.query(stmt);
    const legacyRequests = await client.query(
      `UPDATE movement_requests SET status = 'Pendente de aprovação'
       WHERE status IS NULL OR status = '' RETURNING id`
    );
    if (legacyRequests.rowCount) {
      console.log(`📋 [Solicitações] ${legacyRequests.rowCount} solicitação(ões) antiga(s) marcada(s) como pendente(s).`);
    }
    await client.query(`
      ALTER TABLE movement_requests ALTER COLUMN status SET DEFAULT 'Pendente de aprovação';
      ALTER TABLE movement_requests ALTER COLUMN status SET NOT NULL;
      CREATE INDEX IF NOT EXISTS movement_requests_owner_created_idx
        ON movement_requests (created_by_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS movement_requests_created_idx
        ON movement_requests (created_at DESC);
      CREATE INDEX IF NOT EXISTS movement_requests_status_created_idx
        ON movement_requests (status, created_at DESC);
    `);

    // 8. Compatibilidade: bancos criados pelo init-db.sql antigo tinham restrições que rejeitavam as gravações do app
    //    (serial_number/imei obrigatórios e únicos, FKs RESTRICT). Aqui o schema é relaxado e a coluna JSONB "data" é criada.
    const compatStatements = [
      `ALTER TABLE collaborators ADD COLUMN IF NOT EXISTS sector VARCHAR(100)`,
      `ALTER TABLE collaborators ADD COLUMN IF NOT EXISTS unit VARCHAR(100)`,
      `ALTER TABLE collaborators ADD COLUMN IF NOT EXISTS data JSONB NOT NULL DEFAULT '{}'::jsonb`,
      `ALTER TABLE phone_lines ADD COLUMN IF NOT EXISTS data JSONB NOT NULL DEFAULT '{}'::jsonb`,
      `ALTER TABLE devices ADD COLUMN IF NOT EXISTS data JSONB NOT NULL DEFAULT '{}'::jsonb`,
      `ALTER TABLE movements ADD COLUMN IF NOT EXISTS data JSONB NOT NULL DEFAULT '{}'::jsonb`,
      `ALTER TABLE terms_documents ADD COLUMN IF NOT EXISTS data JSONB NOT NULL DEFAULT '{}'::jsonb`,
      `ALTER TABLE terms_documents ADD COLUMN IF NOT EXISTS file_data TEXT`,
      `ALTER TABLE devices ALTER COLUMN serial_number DROP NOT NULL`,
      `ALTER TABLE devices DROP CONSTRAINT IF EXISTS devices_serial_number_key`,
      `ALTER TABLE devices ALTER COLUMN imei_1 DROP NOT NULL`,
      `ALTER TABLE devices DROP CONSTRAINT IF EXISTS devices_imei_1_key`,
      // IMEI é armazenado criptografado (base64url de IV+TAG+ciphertext), maior que 30 caracteres.
      `ALTER TABLE devices ALTER COLUMN imei_1 TYPE VARCHAR(255)`,
      `ALTER TABLE devices ALTER COLUMN imei_2 TYPE VARCHAR(255)`,
      `ALTER TABLE movements ALTER COLUMN device_imei TYPE VARCHAR(30)`,
      `CREATE UNIQUE INDEX IF NOT EXISTS ux_devices_imei_1 ON devices(imei_1) WHERE imei_1 IS NOT NULL AND imei_1 <> ''`,
      `ALTER TABLE movements DROP CONSTRAINT IF EXISTS movements_device_id_fkey`,
      `ALTER TABLE terms_documents DROP CONSTRAINT IF EXISTS terms_documents_device_id_fkey`,
      `ALTER TABLE terms_documents DROP CONSTRAINT IF EXISTS terms_documents_collaborator_id_fkey`,
    ];
    for (const stmt of compatStatements) {
      try {
        await client.query(stmt);
      } catch (e: any) {
        console.warn(`⚠️ [PostgreSQL] Ajuste de schema ignorado (${e.message}): ${stmt}`);
      }
    }

    // O PostgreSQL não aceita "ADD CONSTRAINT IF NOT EXISTS" (sintaxe inválida).
    // Consulta o catálogo antes de criar, mantendo a migração idempotente.
    const dataSizeChecks: Array<[table: string, constraint: string]> = [
      ['collaborators', 'chk_collaborators_data_size'],
      ['phone_lines', 'chk_phone_lines_data_size'],
      ['devices', 'chk_devices_data_size'],
      ['movements', 'chk_movements_data_size'],
      ['terms_documents', 'chk_terms_data_size'],
    ];
    for (const [table, constraint] of dataSizeChecks) {
      try {
        const exists = await client.query(
          `SELECT 1 FROM pg_constraint WHERE conname = $1 AND conrelid = $2::regclass`,
          [constraint, table]
        );
        if (exists.rowCount === 0) {
          await client.query(
            `ALTER TABLE ${table} ADD CONSTRAINT ${constraint} CHECK (pg_column_size(data) < 65536)`
          );
        }
      } catch (e: any) {
        console.warn(`⚠️ [PostgreSQL] Ajuste de schema ignorado (${e.message}): ${constraint}`);
      }
    }

    // Índices de otimização
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_devices_tag ON devices(tag);
      CREATE INDEX IF NOT EXISTS idx_devices_status ON devices(status);
      CREATE INDEX IF NOT EXISTS idx_lines_phone ON phone_lines(phone_number);
      CREATE INDEX IF NOT EXISTS idx_collab_name ON collaborators(name);
      CREATE INDEX IF NOT EXISTS idx_movements_date ON movements(movement_date);
    `);

    // Renomeia o status de linha legado para o novo estado de catálogo, sem remover registros.
    await client.query(`
      UPDATE phone_lines
         SET status = CASE WHEN status = 'Ativa' THEN 'Em Uso' ELSE status END,
             data = CASE WHEN data->>'status' = 'Ativa' THEN jsonb_set(COALESCE(data, '{}'::jsonb), '{status}', '"Em Uso"'::jsonb, true) ELSE COALESCE(data, '{}'::jsonb) END
       WHERE status = 'Ativa' OR data->>'status' = 'Ativa';
      UPDATE movements
         SET data = jsonb_set(jsonb_set(COALESCE(data, '{}'::jsonb), '{previousLineStatus}',
           CASE WHEN data->>'previousLineStatus' = 'Ativa' THEN '"Em Uso"'::jsonb ELSE COALESCE(data->'previousLineStatus', 'null'::jsonb) END, true),
           '{newLineStatus}', CASE WHEN data->>'newLineStatus' = 'Ativa' THEN '"Em Uso"'::jsonb ELSE COALESCE(data->'newLineStatus', 'null'::jsonb) END, true)
       WHERE data->>'previousLineStatus' = 'Ativa' OR data->>'newLineStatus' = 'Ativa';
    `);

    // 7.1 Migração do campo Setor (cadastro de colaboradores).
    //      Registros anteriores não possuem "sector" no JSONB: ficam Administrativo/TI,
    //      preservando todos os outros dados gravados.
    const sectorMigration = await client.query(`
      UPDATE collaborators
         SET department = 'Administrativo',
             data = COALESCE(data, '{}'::jsonb) || '{"sector":"TI"}'::jsonb
       WHERE data->>'sector' IS NULL OR BTRIM(data->>'sector') = ''
    `);
    if (sectorMigration.rowCount) {
      console.log(`✅ [PostgreSQL] Setor migrado em ${sectorMigration.rowCount} colaborador(es) legado(s).`);
    }

    // 8. Garante que exista ao menos um administrador se a tabela estiver vazia.
    //    Usa INITIAL_ADMIN_USER / INITIAL_ADMIN_PASSWORD do ambiente. Se não houver,
    //    gera uma senha aleatória, imprime uma única vez no log e marca must_change_password.
    //    ON CONFLICT DO NOTHING: NUNCA sobrescreve usuários já cadastrados.
    const adminCountRes = await client.query('SELECT COUNT(*) as cnt FROM system_users');
    if (Number(adminCountRes.rows[0].cnt) === 0) {
      const adminUsername = str(process.env.INITIAL_ADMIN_USER) || 'admin';
      const adminPassword =
        str(process.env.INITIAL_ADMIN_PASSWORD) || randomBytes(16).toString('hex');
      const adminHash = await bcrypt.hash(adminPassword, 10);
      const mustChange = !process.env.INITIAL_ADMIN_PASSWORD;
      const allPerms = ['all', 'dashboard', 'dispositivos', 'dispositivos_edit', 'linhas', 'linhas_edit', 'colaboradores', 'colaboradores_edit', 'movimentacoes', 'solicitacoes', 'termos', 'relatorios', 'configuracoes', 'manage_users'];

      await client.query(`
        INSERT INTO system_users (id, username, password_hash, full_name, email, role, permissions, active, must_change_password)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        ON CONFLICT (username) DO NOTHING;
      `, [`user-${Date.now()}`, adminUsername, adminHash, 'Administrador Inicial', `${adminUsername}@iane.ind.br`, 'admin', allPerms, true, mustChange]);

      if (mustChange) {
        console.log(
          `🔑 [SEGURANÇA] Primeiro administrador criado (sem INITIAL_ADMIN_PASSWORD): usuário="${adminUsername}", senha="${adminPassword}". Altere esta senha no primeiro login.`
        );
      } else {
        console.log(`✅ [SEGURANÇA] Primeiro administrador criado via INITIAL_ADMIN_USER: usuário="${adminUsername}".`);
      }
    }

    console.log('✅ [PostgreSQL] Todas as tabelas e migrações do sistema verificadas com sucesso!');
  } catch (err: any) {
    console.error('⚠️ [PostgreSQL] Erro na automigração:', err.message);
  }
}

async function listBackups(): Promise<BackupFileInfo[]> {
  try {
    await fs.mkdir(BACKUP_DIR, { recursive: true });
    const entries = await fs.readdir(BACKUP_DIR, { withFileTypes: true });
    const files = entries.filter(
      (entry) =>
        entry.isFile() &&
        entry.name.startsWith('iane-backup-') &&
        entry.name.endsWith('.json')
    );

    const infos = await Promise.all(
      files.map(async (entry) => {
        const fullPath = path.join(BACKUP_DIR, entry.name);
        const stat = await fs.stat(fullPath);
        const origin = entry.name.match(/^iane-backup-(manual|scheduled)-/)?.[1] || 'manual';
        return {
          fileName: entry.name,
          createdAt: stat.mtime.toISOString(),
          size: stat.size,
          origin,
        };
      })
    );

    return infos.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  } catch (err: any) {
    if (err?.code !== 'ENOENT') {
      console.warn('⚠️ [Backup] Não foi possível listar os backups:', err?.message || err);
    }
    return [];
  }
}

async function pruneOldBackups(): Promise<void> {
  const backups = await listBackups();
  const expired = backups.slice(BACKUP_RETENTION);
  await Promise.all(
    expired.map((backup) =>
      fs.unlink(path.join(BACKUP_DIR, backup.fileName)).catch(() => undefined)
    )
  );
  if (expired.length > 0) {
    console.log(`🧹 [Backup] ${expired.length} cópia(s) antiga(s) removida(s) pela retenção de ${BACKUP_RETENTION}.`);
  }
}

async function createDatabaseBackup(origin: BackupOrigin): Promise<BackupFileInfo> {
  if (!pool || !isDbConnected) {
    throw new Error('PostgreSQL indisponível. Conecte o banco para gerar o backup.');
  }
  if (backupInProgress) {
    throw Object.assign(new Error('Já existe um backup em andamento. Tente novamente em instantes.'), {
      status: 409,
    });
  }

  backupInProgress = true;
  const createdAt = new Date().toISOString();
  const stamp = createdAt.replace(/[:.]/g, '-');
  const fileName = `iane-backup-${origin}-${stamp}.json`;
  const fullPath = path.join(BACKUP_DIR, fileName);
  const tempPath = `${fullPath}.tmp`;

  try {
    await fs.mkdir(BACKUP_DIR, { recursive: true });
    const handle = await fs.open(tempPath, 'w');
    let bytes = 0;

    // O backup é gravado em blocos. A versão anterior carregava todas as tabelas
    // (incluindo PDFs em base64 de terms_documents) e montava um único JSON em
    // memória, o que estourava o heap do container (mem_limit: 512m) e derrubava
    // a aplicação durante o backup automático.
    const write = async (chunk: string) => {
      if (!chunk) return;
      const buffer = Buffer.from(chunk, 'utf8');
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset);
        offset += bytesWritten;
      }
      bytes += buffer.length;
    };

    try {
      await write(
        `{"format":"iane-postgres-backup","version":1,"createdAt":${JSON.stringify(createdAt)},"origin":${JSON.stringify(origin)},"tables":{`
      );

      let firstTable = true;
      for (const table of BACKUP_TABLES) {
        if (!firstTable) await write(',');
        firstTable = false;
        await write(`${JSON.stringify(table)}:[`);

        // terms_documents guarda PDFs em base64: uma linha por consulta evita
        // carregar vários anexos grandes de uma vez. As demais tabelas usam
        // paginação por chave para manter o uso de memória constante.
        const batchSize = table === 'terms_documents' ? 1 : 500;
        let lastId: string | null = null;
        let firstRow = true;
        let buffer = '';

        const flush = async () => {
          if (!buffer) return;
          const chunk = buffer;
          buffer = '';
          await write(chunk);
        };

        for (;;) {
          const result: { rows: any[] } =
            lastId === null
              ? await pool.query(`SELECT * FROM ${table} ORDER BY id ASC LIMIT $1`, [batchSize])
              : await pool.query(
                  `SELECT * FROM ${table} WHERE id > $1 ORDER BY id ASC LIMIT $2`,
                  [lastId, batchSize]
                );

          if (result.rows.length === 0) break;

          for (const row of result.rows) {
            const serializedRow = `${firstRow ? '' : ','}${JSON.stringify(row)}`;
            firstRow = false;
            if (serializedRow.length >= 1024 * 1024) {
              await flush();
              await write(serializedRow);
            } else {
              buffer += serializedRow;
              if (buffer.length >= 1024 * 1024) await flush();
            }
          }

          lastId = String(result.rows[result.rows.length - 1].id);
          if (result.rows.length < batchSize) break;
        }

        await flush();
        await write(']');
      }

      await write('}}');
    } finally {
      await handle.close();
    }

    await fs.rename(tempPath, fullPath);

    await pruneOldBackups();
    console.log(`💾 [Backup] Cópia ${origin} criada: ${fileName} (${bytes} bytes)`);

    return {
      fileName,
      createdAt,
      size: bytes,
      origin,
    };
  } catch (err) {
    await fs.unlink(tempPath).catch(() => undefined);
    throw err;
  } finally {
    backupInProgress = false;
  }
}

async function runScheduledBackupIfDue(): Promise<void> {
  if (!pool || !isDbConnected) return;

  try {
    const backups = await listBackups();
    const newest = backups[0];
    const ageMs = newest ? Date.now() - new Date(newest.createdAt).getTime() : Infinity;
    const intervalMs = BACKUP_INTERVAL_HOURS * 60 * 60 * 1000;

    if (ageMs < intervalMs) return;
    await createDatabaseBackup('scheduled');
  } catch (err: any) {
    console.warn('⚠️ [Backup] Rotina automática falhou:', err?.message || err);
  }
}

function startBackupScheduler(): void {
  if (backupSchedulerStarted) return;
  backupSchedulerStarted = true;

  // Aguarda a estabilização da migração antes da primeira verificação
  setTimeout(() => {
    void runScheduledBackupIfDue();
  }, 30_000).unref?.();

  backupTimer = setInterval(() => {
    void runScheduledBackupIfDue();
  }, 60 * 60 * 1000);
  backupTimer.unref?.();

  console.log(
    `💾 [Backup] Rotina automática ativa: a cada ${BACKUP_INTERVAL_HOURS}h, retenção de ${BACKUP_RETENTION} arquivo(s) em ${BACKUP_DIR}`
  );
}

async function runMigrations(): Promise<void> {
  const adminUrl = process.env.DATABASE_ADMIN_URL;

  // Migrações exigem DDL (CREATE/ALTER) e ownership das tabelas. O usuário de
  // aplicação (iane_app) tem apenas DML por princípio do menor privilégio, então
  // usamos uma conexão administrativa exclusiva para a automigração, quando
  // DATABASE_ADMIN_URL estiver definida.
  if (adminUrl) {
    const adminPool = new Pool({
      connectionString: adminUrl,
      connectionTimeoutMillis: 5000,
      max: 1,
    });
    try {
      const client = await adminPool.connect();
      try {
        await autoMigrateDatabase(client);
      } finally {
        client.release();
      }
      return;
    } catch (err: any) {
      console.warn(
        '⚠️ [PostgreSQL] Falha ao migrar com DATABASE_ADMIN_URL; tentando com a conexão da aplicação:',
        err?.message || err
      );
    } finally {
      await adminPool.end().catch(() => undefined);
    }
  }

  if (!pool) return;
  const client = await pool.connect();
  try {
    await autoMigrateDatabase(client);
  } finally {
    client.release();
  }
}

async function connectDatabase(attempt = 1): Promise<void> {
  if (!pool) return;
  try {
    await runMigrations();
    isDbConnected = true;
    console.log('✅ [PostgreSQL] Conexão com o banco de dados corporativo estabelecida com sucesso!');
    startBackupScheduler();
  } catch (err: any) {
    isDbConnected = false;
    console.warn(`⚠️ [PostgreSQL] Tentativa ${attempt} de conexão falhou: ${err.message}. Nova tentativa em 5s...`);
    setTimeout(() => connectDatabase(attempt + 1), 5000);
  }
}

if (databaseUrl) {
  pool = new Pool({
    connectionString: databaseUrl,
    connectionTimeoutMillis: 5000,
    idleTimeoutMillis: 10000,
    max: 10,
  });
  pool.on('error', (err) => console.error('⚠️ [PostgreSQL] Erro em conexão ociosa do pool:', err.message));
  connectDatabase();
} else {
  console.log('ℹ️ [PostgreSQL] DATABASE_URL não definida. Defina-a para gravar no banco (ou use ALLOW_MEMORY_FALLBACK=true apenas em desenvolvimento).');
}

// ----------------------------------------------------------------------------
// Middleware de Autenticação JWT e Autorização
// ----------------------------------------------------------------------------
function authenticateToken(req: Request, res: Response, next: NextFunction) {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];

  if (!token) {
    (req as any).user = null;
    return next();
  }

  let decoded: any;
  try {
    decoded = jwt.verify(token, EFFECTIVE_JWT_SECRET, {
      algorithms: ['HS256'],
      issuer: 'iane-devices',
      audience: 'iane-devices-frontend',
    });
  } catch {
    (req as any).user = null;
    return next();
  }

  // Revogação de sessão: o token carrega a versão emitida no login (claim "tv").
  // Alterar senha/permissões, desativar a conta ou sair revoga imediatamente os tokens antigos.
  const tokenVersion = Number(decoded?.tv ?? 0);

  const applyToken = async () => {
    if (pool && isDbConnected) {
      try {
        const r = await pool.query(
          `SELECT full_name as "fullName", username, email, role, permissions, active, token_version
           FROM system_users WHERE id = $1`,
          [decoded.id]
        );
        const dbUser = r.rows[0];
        if (!dbUser || dbUser.active === false || Number(dbUser.token_version ?? 0) !== tokenVersion) {
          (req as any).user = null;
          return;
        }
        // Papel/permissões atuais do banco prevalecem sobre o que foi assinado no token.
        (req as any).user = {
          ...decoded,
          fullName: dbUser.fullName,
          username: dbUser.username,
          email: dbUser.email,
          role: dbUser.role,
          permissions: Array.isArray(dbUser.permissions) ? dbUser.permissions : [],
        };
      } catch {
        // Falha transitória do banco: mantém o token; as rotas de dados respondem 503.
        (req as any).user = decoded;
      }
      return;
    }

    const memUser = memoryStore.users.find((u) => u.id === decoded.id);
    if (!memUser) {
      // Sem banco, um usuário removido do store também tem a sessão invalidada.
      (req as any).user = null;
      return;
    }
    if (!memUser.active || (memUser.tokenVersion || 0) !== tokenVersion) {
      (req as any).user = null;
      return;
    }
    (req as any).user = {
      ...decoded,
      fullName: memUser.fullName,
      username: memUser.username,
      email: memUser.email,
      role: memUser.role,
      permissions: memUser.permissions,
    };
  };

  applyToken()
    .catch(() => {
      (req as any).user = decoded;
    })
    .finally(next);
}

app.use(authenticateToken);

function requireAuth(req: Request, res: Response, next: NextFunction) {
  if (!(req as any).user) {
    return res.status(401).json({ success: false, message: 'Não autorizado. Faça login para continuar.' });
  }
  next();
}

function requirePermission(permission: string) {
  return (req: Request, res: Response, next: NextFunction) => {
    const user = (req as any).user;
    if (!user) {
      return res.status(401).json({ success: false, message: 'Não autorizado. Faça login para continuar.' });
    }
    if (user.role === 'admin') return next();
    const perms = Array.isArray(user.permissions) ? user.permissions : [];
    if (perms.includes('all') || perms.includes(permission)) {
      return next();
    }
    return res.status(403).json({ success: false, message: 'Acesso negado. Permissão insuficiente.' });
  };
}

/**
 * Permite a leitura quando o usuário possui QUALQUER um dos módulos informados.
 * A sincronização do front-end lê as seis bases de uma vez, por isso a leitura é
 * liberada para quem tem acesso a pelo menos um módulo (as escritas continuam restritas).
 */
function requireAnyPermission(permissions: readonly string[]) {
  return (req: Request, res: Response, next: NextFunction) => {
    const user = (req as any).user;
    if (!user) {
      return res.status(401).json({ success: false, message: 'Não autorizado. Faça login para continuar.' });
    }
    if (user.role === 'admin') return next();
    const perms = Array.isArray(user.permissions) ? user.permissions : [];
    if (perms.includes('all') || permissions.some((p) => perms.includes(p))) {
      return next();
    }
    return res.status(403).json({ success: false, message: 'Acesso negado. Permissão insuficiente.' });
  };
}

const requireReadAccess = requireAnyPermission(SHARED_READ_PERMISSIONS);

const integratedRequests = process.env.REQUESTS_INTEGRATION_ENABLED === 'true';

function requireRequestsAccess(req: Request, res: Response, next: NextFunction) {
  const user = (req as any).user;
  if (!canReadRequests(user.role, user.permissions)) {
    return res.status(403).json({ success: false, message: 'Usuário sem permissão para consultar solicitações.' });
  }
  next();
}

function requireRequestCreator(req: Request, res: Response, next: NextFunction) {
  if (!canCreateRequests((req as any).user.permissions)) {
    return res.status(403).json({ success: false, message: 'Usuário sem permissão para abrir solicitações.' });
  }
  next();
}

function requireLegacyRequestApprover(req: Request, res: Response, next: NextFunction) {
  if (!canDecideLegacyRequests((req as any).user?.role)) {
    return res.status(403).json({ success: false, message: 'Somente administradores podem decidir solicitações legadas.' });
  }
  next();
}

// Operações que expõem a base inteira (backup/restauração) são exclusivas do super administrador.
function requireAdmin(req: Request, res: Response, next: NextFunction) {
  const user = (req as any).user;
  if (!user) {
    return res.status(401).json({ success: false, message: 'Não autorizado. Faça login para continuar.' });
  }
  if (user.role !== 'admin') {
    return res.status(403).json({ success: false, message: 'Acesso restrito ao administrador do sistema.' });
  }
  next();
}

// Rotas públicas
const PUBLIC_PATHS = ['/api/health', '/api/auth/login'];
app.use((req, res, next) => {
  if (PUBLIC_PATHS.some(p => req.path === p)) return next();
  // Protege todas as rotas /api
  if (req.path.startsWith('/api/')) {
    return requireAuth(req, res, next);
  }
  next();
});

// Rotas de dados exigem o PostgreSQL. Sem banco, respondem 503 para que o front-end mantenha a gravação
// na fila e tente de novo (antes o servidor respondia "sucesso" gravando só em memória).
const DB_REQUIRED_PREFIXES = ['/api/devices', '/api/lines', '/api/collaborators', '/api/movements', '/api/requests', '/api/terms', '/api/catalogs', '/api/audit-logs', '/api/sync', '/api/database', '/api/backup', '/api/computers/'];
app.use((req, res, next) => {
  if (!ALLOW_MEMORY_FALLBACK && !isDbConnected && DB_REQUIRED_PREFIXES.some(p => req.path.startsWith(p))) {
    return res.status(503).json({
      success: false,
      message: 'Banco de dados PostgreSQL indisponível no momento. A gravação será tentada novamente.',
    });
  }
  next();
});

// ----------------------------------------------------------------------------
// ROTAS DA API REST (/api/*)
// ----------------------------------------------------------------------------

// 1. Status e Health Check
app.get('/api/health', async (_req, res) => {
  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    database: isDbConnected ? 'connected' : 'memory_fallback',
    environment: isProduction ? 'production' : 'development',
  });
});

// 2. Autenticação e Login Corporativo
app.post('/api/auth/login', async (req, res) => {
  const ip = clientIp(req);
  const { username, password } = req.body || {};
  const trimmedUser = (username || '').trim().toLowerCase();
  const trimmedPass = (password || '').trim();

  if (!trimmedUser || !trimmedPass) {
    return res.status(400).json({ success: false, message: 'Usuário e senha são obrigatórios.' });
  }

  // Rate limiting: bloqueia por IP e por usuário após N falhas.
  const blocked = isLoginBlocked(ip, trimmedUser);
  if (blocked.blocked) {
    return res.status(429).json({
      success: false,
      message: 'Muitas tentativas de login. Tente novamente em instantes.',
      retryAfter: Math.ceil(blocked.remainingMs / 1000),
    });
  }

  // Hash falso para usuários que não existem: evita timing attack revelando se o usuário existe.
  const dummyHash = '$2b$10$dummyhashfortimingattackprevention0000000000000000';

  let dbUser: any = null;
  let userFound = false;

  if (pool && isDbConnected) {
    try {
      const userRes = await pool.query(
        'SELECT id, username, password_hash, full_name as "fullName", email, role, permissions, active, token_version FROM system_users WHERE LOWER(username) = $1 OR LOWER(email) = $1',
        [trimmedUser]
      );
      userFound = userRes.rows.length > 0;
      if (userFound) dbUser = userRes.rows[0];
    } catch {
      // Falha transitória: não revela detalhes.
      return res.status(503).json({
        success: false,
        message: 'Não foi possível validar as credenciais agora. Tente novamente em instantes.',
      });
    }
  } else if (ALLOW_MEMORY_FALLBACK) {
    const memUser = memoryStore.users.find(
      (u) => (u.username.toLowerCase() === trimmedUser || u.email?.toLowerCase() === trimmedUser)
    );
    userFound = !!memUser;
    if (memUser) dbUser = { ...memUser, password_hash: memUser.passwordHash, token_version: memUser.tokenVersion };
  }

  // Sempre executa bcrypt (mesmo para usuário inexistente) para evitar timing attack.
  const hashToCompare = dbUser?.password_hash || dummyHash;
  let isMatch = false;
  try {
    if (dbUser?.password_hash && (dbUser.password_hash.startsWith('$2a$') || dbUser.password_hash.startsWith('$2b$'))) {
      isMatch = await bcrypt.compare(trimmedPass, dbUser.password_hash);
    } else {
      // Hash falso: sempre falha, mas gasta o mesmo tempo de bcrypt.
      await bcrypt.compare(trimmedPass, dummyHash);
    }
  } catch {
    isMatch = false;
  }

  // Remove bloqueio apenas se login for bem-sucedido.
  if (isMatch && userFound) {
    clearLoginFails(ip, trimmedUser);

    if (!dbUser.active) {
      // Conta desativada: mesma resposta genérica que senha errada (não revela se a conta existe).
      registerLoginFail(ip, trimmedUser);
      return res.status(401).json({ success: false, message: 'Usuário ou senha inválidos.' });
    }

    const userPayload = {
      id: dbUser.id,
      username: dbUser.username,
      fullName: dbUser.fullName,
      email: dbUser.email,
      role: dbUser.role,
      permissions: Array.isArray(dbUser.permissions) ? dbUser.permissions : ['all'],
    };

    const token = jwt.sign(
      { ...userPayload, tv: Number(dbUser.token_version ?? 0) },
      EFFECTIVE_JWT_SECRET,
      {
        expiresIn: JWT_EXPIRES_IN as jwt.SignOptions['expiresIn'],
        algorithm: 'HS256',
        issuer: 'iane-devices',
        audience: 'iane-devices-frontend',
      }
    );

    return res.json({
      success: true,
      user: userPayload,
      token,
    });
  }

  // Falha de autenticação (usuário inexistente, senha errada ou conta desativada): mesma resposta.
  registerLoginFail(ip, trimmedUser);
  return res.status(401).json({ success: false, message: 'Usuário ou senha inválidos.' });
});

// Encerra a sessão revogando os tokens já emitidos (inclusive em outros dispositivos).
app.post('/api/auth/logout', requireAuth, async (req, res) => {
  const user = (req as any).user;
  try {
    if (pool && isDbConnected) {
      await pool.query(
        'UPDATE system_users SET token_version = token_version + 1 WHERE id = $1',
        [user.id]
      );
    } else {
      const memUser = memoryStore.users.find((u) => u.id === user.id);
      if (memUser) memUser.tokenVersion = (memUser.tokenVersion || 0) + 1;
    }
    return res.json({ success: true, message: 'Sessão encerrada com sucesso.' });
  } catch (e: any) {
    return res.status(500).json({ success: false, message: 'Não foi possível encerrar a sessão no servidor.' });
  }
});

// 3. Gestão de Usuários (RBAC / CRUD de Operadores)
app.get('/api/users', requirePermission('manage_users'), async (_req, res) => {
  if (pool && isDbConnected) {
    try {
      const result = await pool.query(`
        SELECT id, username, full_name as "fullName", email, role, permissions, active, created_at as "createdAt"
        FROM system_users
        ORDER BY created_at ASC
      `);
      return res.json({ success: true, data: result.rows });
    } catch (err: any) {
      throw err;
    }
  }
  // Fallback
  const safeUsers = memoryStore.users.map(({ passwordHash, ...rest }) => rest);
  res.json({ success: true, data: safeUsers });
});

app.post('/api/users', requirePermission('manage_users'), async (req, res) => {
  const { username, fullName, email, password, role, permissions, active } = req.body || {};
  const requester = (req as any).user;

  if (!username || !fullName || !password) {
    return res.status(400).json({ success: false, message: 'Nome, usuário e senha são obrigatórios.' });
  }

  // Senha forte obrigatória (LGPD - medida de segurança técnica).
  const pwCheck = validatePasswordStrength(String(password || ''));
  if (!pwCheck.ok) {
    return res.status(400).json({ success: false, message: pwCheck.message });
  }

  const trimmedUsername = username.trim();
  const id = `user-${Date.now()}`;

  // Lista conhecida de permissions válidas.
  const VALID_PERMISSIONS = [
    'all', 'dashboard', 'dispositivos', 'dispositivos_edit',
    'linhas', 'linhas_edit', 'colaboradores', 'colaboradores_edit',
    'movimentacoes', 'solicitacoes', 'solicitacoes_criar', 'termos', 'relatorios', 'configuracoes', 'manage_users',
  ];

  const userRole = role === undefined ? 'operador' : parseUserRole(role);
  if (!userRole) {
    return res.status(400).json({
      success: false,
      message: `Role inválida. Valores permitidos: ${USER_ROLES.join(', ')}.`,
    });
  }

  let userPerms: string[];
  if (Array.isArray(permissions)) {
    const invalidPerms = permissions.filter((p: string) => !VALID_PERMISSIONS.includes(p));
    if (invalidPerms.length > 0) {
      return res.status(400).json({
        success: false,
        message: `Permissão(ões) inválida(s): ${invalidPerms.join(', ')}.`,
      });
    }
    userPerms = [...new Set(permissions)];
  } else {
    userPerms = ['dashboard', 'dispositivos', 'linhas', 'colaboradores', 'solicitacoes'];
  }

  // Perfis com acesso ampliado e permissões de gestão exigem administrador.
  const needsAdmin = isPrivilegedUserRole(userRole) || userPerms.includes('manage_users') || userPerms.includes('all');
  if (needsAdmin && requester?.role !== 'admin') {
    return res.status(403).json({
      success: false,
      message: 'Apenas administradores podem criar contas de Administrador ou Gestor, ou conceder permissões de gestão.',
    });
  }

  const userActive = active !== undefined ? !!active : true;
  const passwordHash = await bcrypt.hash(String(password).trim(), 10);

  if (pool && isDbConnected) {
    try {
      // Verifica duplicação
      const existing = await pool.query('SELECT id FROM system_users WHERE LOWER(username) = LOWER($1)', [trimmedUsername]);
      if (existing.rows.length > 0) {
        return res.status(400).json({ success: false, message: 'Este nome de usuário já está em uso.' });
      }

      const result = await pool.query(`
        INSERT INTO system_users (id, username, password_hash, full_name, email, role, permissions, active)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        RETURNING id, username, full_name as "fullName", email, role, permissions, active, created_at as "createdAt"
      `, [id, trimmedUsername, passwordHash, fullName.trim(), email?.trim() || null, userRole, userPerms, userActive]);

      return res.status(201).json({ success: true, data: result.rows[0], message: 'Usuário criado com sucesso.' });
    } catch (err: any) {
      if (err?.code === '23505') {
        return res.status(409).json({ success: false, message: 'Este nome de usuário já está em uso.' });
      }
      throw err;
    }
  }

  // Fallback
  if (memoryStore.users.some(u => u.username.toLowerCase() === trimmedUsername.toLowerCase())) {
    return res.status(400).json({ success: false, message: 'Este nome de usuário já está em uso.' });
  }
  const newUser = {
    id,
    username: trimmedUsername,
    passwordHash,
    fullName: fullName.trim(),
    email: email?.trim(),
    role: userRole,
    permissions: userPerms,
    active: userActive,
    tokenVersion: 0,
    createdAt: new Date().toISOString(),
  };
  memoryStore.users.push(newUser);
  const { passwordHash: _, ...safeUser } = newUser;
  res.status(201).json({ success: true, data: safeUser, message: 'Usuário criado com sucesso.' });
});

app.put('/api/users/:id', requirePermission('manage_users'), async (req, res) => {
  const { id } = req.params;
  const body = req.body || {};
  const { fullName, email, password, role, permissions, active } = body;

  const nextRole = parseUserRole(role);
  if (role !== undefined && !nextRole) {
    return res.status(400).json({
      success: false,
      message: `Role inválida. Valores permitidos: ${USER_ROLES.join(', ')}.`,
    });
  }
  const editorIsAdmin = (req as any).user?.role === 'admin';
  // Um gestor de usuários delegado não pode assumir uma conta de acesso ampliado.
  const canEditRole = (currentRole: string) =>
    editorIsAdmin || (!isPrivilegedUserRole(currentRole) && !isPrivilegedUserRole(nextRole));
  const privilegedRoleMessage = 'Apenas administradores podem editar contas de Administrador ou Gestor ou atribuir esses perfis.';

  const usernameProvided = Object.prototype.hasOwnProperty.call(body, 'username');
  const newUsername = usernameProvided ? String(body.username ?? '').trim() : undefined;

  if (usernameProvided) {
    if (
      !newUsername ||
      newUsername.length < 3 ||
      newUsername.length > 100 ||
      !/^[A-Za-z0-9._@-]+$/.test(newUsername)
    ) {
      return res.status(400).json({
        success: false,
        message: 'O nome de usuário deve ter de 3 a 100 caracteres e usar apenas letras, números, ponto, hífen, underline ou @.',
      });
    }
  }

  if (pool && isDbConnected) {
    try {
      const currentRes = await pool.query(
        'SELECT username, role, permissions, active FROM system_users WHERE id = $1',
        [id]
      );
      if (currentRes.rows.length === 0) {
        return res.status(404).json({ success: false, message: 'Usuário não encontrado.' });
      }
      const currentUser = currentRes.rows[0];
      if (!canEditRole(currentUser.role)) {
        return res.status(403).json({ success: false, message: privilegedRoleMessage });
      }

      // Somente o Super Admin pode alterar o nome de login de um usuário.
      if (
        newUsername !== undefined &&
        newUsername.toLowerCase() !== String(currentUser.username || '').toLowerCase() &&
        (req as any).user?.role !== 'admin'
      ) {
        return res.status(403).json({
          success: false,
          message: 'Apenas o Super Admin pode alterar o nome de login.',
        });
      }

      if (newUsername !== undefined) {
        const duplicate = await pool.query(
          'SELECT id FROM system_users WHERE LOWER(username) = LOWER($1) AND id <> $2',
          [newUsername, id]
        );
        if (duplicate.rows.length > 0) {
          return res.status(409).json({ success: false, message: 'Este nome de usuário já está em uso por outro operador.' });
        }
      }

      const passwordChanged = Boolean(password && String(password).trim());
      const roleChanged = nextRole !== undefined && nextRole !== currentUser.role;
      const activeChanged = active !== undefined && Boolean(active) !== Boolean(currentUser.active);

      // Lista conhecida de permissions válidas.
      const VALID_PERMISSIONS = [
        'all', 'dashboard', 'dispositivos', 'dispositivos_edit',
        'linhas', 'linhas_edit', 'colaboradores', 'colaboradores_edit',
        'movimentacoes', 'solicitacoes', 'solicitacoes_criar', 'termos', 'relatorios', 'configuracoes', 'manage_users',
      ];

      if (permissions !== undefined) {
        if (!Array.isArray(permissions)) {
          return res.status(400).json({ success: false, message: 'Permissions deve ser uma lista.' });
        }
        const invalidPerms = permissions.filter((p: string) => !VALID_PERMISSIONS.includes(p));
        if (invalidPerms.length > 0) {
          return res.status(400).json({
            success: false,
            message: `Permissão(ões) inválida(s): ${invalidPerms.join(', ')}.`,
          });
        }
      }

      if (passwordChanged) {
        const pwCheck = validatePasswordStrength(String(password || ''));
        if (!pwCheck.ok) {
          return res.status(400).json({ success: false, message: pwCheck.message });
        }
      }

      // Impede rebaixar ou desativar o último administrador ativo.
      const willCeaseToBeAdmin =
        currentUser.role === 'admin' &&
        currentUser.active === true &&
        ((roleChanged && nextRole !== 'admin') || (activeChanged && !active));
      if (willCeaseToBeAdmin) {
        const remainingAdmins = await pool.query(
          "SELECT COUNT(*) as cnt FROM system_users WHERE role = 'admin' AND active = true AND id <> $1",
          [id]
        );
        if (Number(remainingAdmins.rows[0].cnt) === 0) {
          return res.status(403).json({
            success: false,
            message: 'Não é possível rebaixar ou desativar o último administrador ativo. Cadastre outro administrador antes.',
          });
        }
      }

      const fields: string[] = [];
      const values: any[] = [];
      const setField = (column: string, value: any) => {
        values.push(value);
        fields.push(`${column} = $${values.length}`);
      };

      const currentPermissions = Array.isArray(currentUser.permissions) ? currentUser.permissions : [];
      const permissionsChanged =
        permissions !== undefined &&
        JSON.stringify([...permissions].sort()) !== JSON.stringify([...currentPermissions].sort());

      if (newUsername !== undefined) setField('username', newUsername);
      if (fullName !== undefined) setField('full_name', String(fullName).trim());
      if (email !== undefined) setField('email', String(email).trim() || null);
      if (nextRole !== undefined) setField('role', nextRole);
      if (permissions !== undefined) setField('permissions', permissions);
      if (active !== undefined) setField('active', active);
      if (passwordChanged) {
        setField('password_hash', await bcrypt.hash(String(password).trim(), 10));
      }

      if (fields.length === 0) {
        return res.status(400).json({ success: false, message: 'Nenhuma alteração informada.' });
      }

      values.push(id);
      const result = await pool.query(
        `UPDATE system_users
         SET ${fields.join(', ')}
         WHERE id = $${values.length}
         RETURNING id, username, full_name as "fullName", email, role, permissions, active, created_at as "createdAt"`,
        values
      );

      // Senha, papel, permissões ou status realmente alterados: revoga tokens emitidos antes da mudança.
      // Trocar apenas o nome de login (ou nome/e-mail) mantém a sessão, pois o vínculo do token é pelo ID.
      if (passwordChanged || roleChanged || permissionsChanged || activeChanged) {
        await pool.query(
          'UPDATE system_users SET token_version = token_version + 1 WHERE id = $1',
          [id]
        );
      }

      return res.json({ success: true, data: result.rows[0], message: 'Usuário atualizado com sucesso.' });
    } catch (err: any) {
      if (err?.code === '23505') {
        return res.status(409).json({ success: false, message: 'Este nome de usuário já está em uso por outro operador.' });
      }
      throw err;
    }
  }

  // Fallback
  const user = memoryStore.users.find(u => u.id === id);
  if (!user) return res.status(404).json({ success: false, message: 'Usuário não encontrado.' });
  if (!canEditRole(user.role)) {
    return res.status(403).json({ success: false, message: privilegedRoleMessage });
  }

  // Somente o Super Admin pode alterar o nome de login de um usuário.
  if (
    newUsername !== undefined &&
    newUsername.toLowerCase() !== user.username.toLowerCase() &&
    (req as any).user?.role !== 'admin'
  ) {
    return res.status(403).json({
      success: false,
      message: 'Apenas o Super Admin pode alterar o nome de login.',
    });
  }

  if (newUsername !== undefined) {
    if (memoryStore.users.some(u => u.id !== id && u.username.toLowerCase() === newUsername.toLowerCase())) {
      return res.status(409).json({ success: false, message: 'Este nome de usuário já está em uso por outro operador.' });
    }
    user.username = newUsername;
  }

  const passwordChanged = Boolean(password && String(password).trim());
  const roleChanged = nextRole !== undefined && nextRole !== user.role;
  const activeChanged = active !== undefined && Boolean(active) !== Boolean(user.active);

  // Lista conhecida de permissions válidas.
  const VALID_PERMISSIONS = [
    'all', 'dashboard', 'dispositivos', 'dispositivos_edit',
    'linhas', 'linhas_edit', 'colaboradores', 'colaboradores_edit',
    'movimentacoes', 'solicitacoes', 'solicitacoes_criar', 'termos', 'relatorios', 'configuracoes', 'manage_users',
  ];

  if (permissions !== undefined) {
    if (!Array.isArray(permissions)) {
      return res.status(400).json({ success: false, message: 'Permissions deve ser uma lista.' });
    }
    const invalidPerms = permissions.filter((p: string) => !VALID_PERMISSIONS.includes(p));
    if (invalidPerms.length > 0) {
      return res.status(400).json({
        success: false,
        message: `Permissão(ões) inválida(s): ${invalidPerms.join(', ')}.`,
      });
    }
  }

  if (passwordChanged) {
    if (String(password).trim().length < 12) {
      return res.status(400).json({
        success: false,
        message: 'A senha deve ter no mínimo 12 caracteres.',
      });
    }
  }

  // Impede rebaixar ou desativar o último administrador ativo (fallback em memória).
  const willCeaseToBeAdminFallback =
    user.role === 'admin' &&
    user.active === true &&
    ((roleChanged && nextRole !== 'admin') || (activeChanged && !active));
  if (willCeaseToBeAdminFallback) {
    const remainingAdmins = memoryStore.users.filter(
      u => u.id !== id && u.role === 'admin' && u.active === true
    ).length;
    if (remainingAdmins === 0) {
      return res.status(403).json({
        success: false,
        message: 'Não é possível rebaixar ou desativar o último administrador ativo. Cadastre outro administrador antes.',
      });
    }
  }

  const permissionsChanged =
    permissions !== undefined &&
    JSON.stringify([...permissions].sort()) !== JSON.stringify([...(user.permissions || [])].sort());

  if (fullName !== undefined) user.fullName = String(fullName).trim();
  if (email !== undefined) user.email = String(email).trim();
  if (nextRole !== undefined) user.role = nextRole;
  if (permissions !== undefined) user.permissions = permissions;
  if (active !== undefined) user.active = active;
  if (passwordChanged) user.passwordHash = await bcrypt.hash(String(password).trim(), 10);

  if (passwordChanged || roleChanged || permissionsChanged || activeChanged) {
    user.tokenVersion = (user.tokenVersion || 0) + 1;
  }

  const { passwordHash: _, ...safeUser } = user;
  res.json({ success: true, data: safeUser, message: 'Usuário atualizado com sucesso.' });
});

app.delete('/api/users/:id', requirePermission('manage_users'), async (req, res) => {
  const { id } = req.params;

  if (pool && isDbConnected) {
    try {
      // Impede remover o último administrador ativo.
      const target = await pool.query('SELECT role, active FROM system_users WHERE id = $1', [id]);
      if (target.rows.length === 0) {
        return res.status(404).json({ success: false, message: 'Usuário não encontrado.' });
      }
      const isLastAdmin =
        target.rows[0].role === 'admin' &&
        target.rows[0].active === true &&
        (await pool.query(
          "SELECT COUNT(*) as cnt FROM system_users WHERE role = 'admin' AND active = true AND id <> $1",
          [id]
        )).rows[0].cnt === '0';

      if (isLastAdmin) {
        return res.status(403).json({
          success: false,
          message: 'Não é possível excluir o último administrador ativo. Cadastre outro administrador antes.',
        });
      }

      await pool.query('DELETE FROM system_users WHERE id = $1', [id]);
      return res.json({ success: true, message: 'Usuário excluído com sucesso.' });
    } catch (err: any) {
      throw err;
    }
  }

  // Fallback
  const idx = memoryStore.users.findIndex(u => u.id === id);
  if (idx === -1) return res.status(404).json({ success: false, message: 'Usuário não encontrado.' });
  const target = memoryStore.users[idx];
  const isLastAdmin =
    target.role === 'admin' &&
    target.active === true &&
    memoryStore.users.filter(u => u.id !== id && u.role === 'admin' && u.active === true).length === 0;

  if (isLastAdmin) {
    return res.status(403).json({
      success: false,
      message: 'Não é possível excluir o último administrador ativo. Cadastre outro administrador antes.',
    });
  }
  memoryStore.users.splice(idx, 1);
  res.json({ success: true, message: 'Usuário excluído com sucesso.' });
});

// 4. Dispositivos (Smartphones)
// ----------------------------------------------------------------------------
// Persistência: helpers compartilhados (rotas individuais + batch-upload)
// Cada registro é gravado nas colunas relacionais E no campo JSONB "data", que
// guarda o objeto completo enviado pelo front-end (nenhum campo se perde).
// ----------------------------------------------------------------------------
class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

type Queryable = { query: (text: string, params?: any[]) => Promise<any> };

const str = (v: any): string | null =>
  v === undefined || v === null || String(v).trim() === '' ? null : String(v).trim();
const num = (v: any): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const todayISO = (date: Date = new Date()) => {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
};
const withId = (body: any, prefix: string) => ({ ...(body || {}), id: body?.id || `${prefix}-${Date.now()}` });

// ----------------------------------------------------------------------------
// Validação de corpo JSON / JSONB (equivalente a Zod com allowlist de chaves)
// Não há dependência de zod; validação nativa implementada aqui.
// Regras:
//   1. Allowlist de chaves por entidade (chaves desconhecidas → 400).
//   2. Bloqueia chaves perigosas: __proto__, constructor, prototype.
//   3. Limita profundidade de aninhamento a 10 níveis.
//   4. Limita strings a 5 MB (5 * 1024 * 1024 bytes).
//   5. Bloqueia strings contendo <script (XSS) → 400.
// ----------------------------------------------------------------------------
const MAX_JSON_DEPTH = 10;
const MAX_STRING_BYTES = 5 * 1024 * 1024; // 5 MB
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SCRIPT_PATTERN = /<script\b/i;

// Allowlist de chaves permitidas por entidade (chaves do JSONB "data").
const JSON_ALLOWLIST: Record<string, Set<string>> = {
  devices: new Set([
    'assetTag','brand','model','serialNumber','purchaseDate','purchaseValue',
    'condition','status','sector','unit','currentDepartment','currentCollaboratorId',
    'currentLineId','associatedLineId','associatedPhoneNumber','stockCustodyNotes',
    'imei1','imei2','notes',
  ]),
  lines: new Set([
    'phoneNumber','carrier','accountNumber','planName','monthlyCost','status',
    'currentDeviceId','currentCollaboratorId','associatedDeviceId','associatedDeviceTag',
    'associatedDeviceModel','department','unit','notes',
  ]),
  collaborators: new Set([
    'fullName','registrationNumber','department','sector','unit','position',
    'corporateEmail','contactPhone','cpf','status','notes',
  ]),
  movements: newSetLike([
    'flowType','deviceId','deviceTag','deviceModel','deviceImei','originCollaboratorId',
    'originCollaboratorName','destinationCollaboratorId','destinationCollaboratorName',
    'movementType','movementDate','operatorName','conditionAtMovement','accessoriesReturned',
    'reason','stockTransit','accessoriesIncluded',
  ]),
  terms: new Set([
    'code','type','collaboratorId','collaboratorName','deviceId','deviceTag','deviceModel',
    'phoneNumber','date','status','fileName','notes','accessoriesList','clauses',
  ]),
  catalogs: new Set(['name', 'id']),
};

// Helper para o allowlist de movements (evita duplicação de Set literal)
function newSetLike(items: string[]): Set<string> {
  return new Set(items);
}

function validateJsonDepth(value: any, depth: number = 0): void {
  if (depth > MAX_JSON_DEPTH) {
    const err: any = new Error(`Objeto JSON excede profundidade máxima de ${MAX_JSON_DEPTH} níveis.`);
    err.status = 400;
    throw err;
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const [k, v] of Object.entries(value)) {
      if (DANGEROUS_KEYS.has(k)) {
        const err: any = new Error(`Chave JSON não permitida: "${k}".`);
        err.status = 400;
        throw err;
      }
      if (typeof v === 'string') {
        const byteLen = Buffer.byteLength(v, 'utf8');
        if (byteLen > MAX_STRING_BYTES) {
          const err: any = new Error(`String excede 5 MB (${byteLen} bytes).`);
          err.status = 413;
          throw err;
        }
        if (SCRIPT_PATTERN.test(v)) {
          const err: any = new Error('String contém tag <script> não permitida.');
          err.status = 400;
          throw err;
        }
      }
      validateJsonDepth(v, depth + 1);
    }
  } else if (Array.isArray(value)) {
    for (const item of value) validateJsonDepth(item, depth + 1);
  }
}

function validateJsonBody(entity: string, body: any): void {
  const allowed = JSON_ALLOWLIST[entity];
  if (!allowed) return; // entidade sem allowlist: não valida chaves

  const data = body.data || {};
  if (data && typeof data === 'object') {
    for (const k of Object.keys(data)) {
      if (!allowed.has(k)) {
        const err: any = new Error(`Chave não permitida no JSONB de ${entity}: "${k}".`);
        err.status = 400;
        throw err;
      }
    }
    validateJsonDepth(data);
  }

  // Valida também campos de string de nível superior do corpo (ex.: notes, reason)
  for (const [k, v] of Object.entries(body)) {
    if (typeof v === 'string') {
      const byteLen = Buffer.byteLength(v, 'utf8');
      if (byteLen > MAX_STRING_BYTES) {
        const err: any = new Error(`Campo "${k}" excede 5 MB (${byteLen} bytes).`);
        err.status = 413;
        throw err;
      }
      if (SCRIPT_PATTERN.test(v)) {
        const err: any = new Error(`Campo "${k}" contém tag <script> não permitida.`);
        err.status = 400;
        throw err;
      }
    }
  }
}

// Middleware de validação JSONB por entidade.
function jsonBodyValidator(entity: string) {
  return (req: any, _res: any, next: any) => {
    try {
      validateJsonBody(entity, req.body || {});
      next();
    } catch (err: any) {
      next(err);
    }
  };
}

// Junta o objeto completo (JSONB) com as colunas relacionais; coluna preenchida prevalece
function mergeRow(row: any): any {
  const { data, ...cols } = row;
  const out: any = { ...(data || {}) };
  for (const [k, v] of Object.entries(cols)) {
    if (v !== null && v !== undefined) out[k] = v;
  }
  // datas de criação/atualização: mantém o formato original gravado pelo front-end
  for (const k of ['createdAt', 'updatedAt']) {
    if (data && data[k]) out[k] = data[k];
  }
  return out;
}

function readStoredDeliveryCpf(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  return parseDeliveryCpf(isEncrypted(value) ? decrypt(value) : value);
}

function mapRequestRow(row: any) {
  const createdAt = row.createdAt instanceof Date ? row.createdAt.toISOString() : String(row.createdAt || '');
  const decidedAt = row.decidedAt instanceof Date ? row.decidedAt.toISOString() : row.decidedAt || undefined;
  const safeData = row.data && typeof row.data === 'object' ? { ...row.data } : {};
  if (row.type === 'Entrega' && typeof safeData.cpf === 'string') {
    safeData.cpf = maskDeliveryCpf(readStoredDeliveryCpf(safeData.cpf) || safeData.cpf);
  }
  if (safeData.integration?.managed) {
    const { ticketId, publicId, updatedAt, checklist, completionObservedAt, history, syncError } = safeData.integration;
    safeData.integration = {
      managed: true, ticketId, updatedAt, checklist, completionObservedAt, history, syncError,
      ticketUrl: ticketPortalLink(publicId),
    };
  }
  return {
    id: String(row.id),
    type: row.type,
    requesterId: String(row.requesterId),
    requesterName: String(row.requesterName || ''),
    createdAt,
    status: row.status || 'Pendente de aprovação',
    decidedById: row.decidedById || undefined,
    decidedByName: row.decidedByName || undefined,
    decidedAt,
    rejectionReason: row.rejectionReason || undefined,
    movementIds: Array.isArray(row.movementIds) ? row.movementIds : [],
    data: safeData,
  };
}

function toHttpError(err: any): { status: number; message: string } {
  if (err instanceof HttpError) return { status: err.status, message: err.message };
  const code = String(err?.code || '');
  if (code === '23505') return { status: 409, message: `Registro duplicado no banco de dados: ${err.detail || err.message}` };
  if (code === '23503') return { status: 409, message: `Vínculo inválido, o registro relacionado não existe no banco: ${err.detail || err.message}` };
  if (['23502', '22P02', '22001', '22007', '22003'].includes(code)) return { status: 400, message: `Dados inválidos: ${err.message}` };
  return { status: 500, message: err?.message || 'Erro interno ao gravar no banco de dados.' };
}

// Envolve uma rota: qualquer erro vira JSON com status HTTP coerente (400/409 = rejeição definitiva, 5xx = tentar de novo)
function route(fn: (req: Request, res: Response) => Promise<any>) {
  return async (req: Request, res: Response) => {
    try {
      await fn(req, res);
    } catch (err: any) {
      const { status, message: detail } = toHttpError(err);
      const message = isRequestSubmission(req) && !(err instanceof HttpError)
        ? 'Não foi possível gravar a solicitação.' : detail;
      console.error(`⚠️ [${req.method} ${req.path}] ${status}: ${message}`);
      if (!res.headersSent) res.status(status).json({ success: false, message, error: message });
    }
  };
}

async function upsertCollaborator(q: Queryable, c: any, overwrite = true) {
  const name = str(c.fullName ?? c.name);
  if (!name) throw new HttpError(400, 'O nome do colaborador é obrigatório.');
  const onConflict = overwrite
    ? `DO UPDATE SET name = EXCLUDED.name, registration_id = EXCLUDED.registration_id, department = EXCLUDED.department,
         sector = EXCLUDED.sector, unit = EXCLUDED.unit, role = EXCLUDED.role, email = EXCLUDED.email, phone = EXCLUDED.phone, active = EXCLUDED.active, data = EXCLUDED.data`
    : 'DO NOTHING';
  await q.query(
    `INSERT INTO collaborators (id, name, registration_id, department, sector, unit, role, email, phone, active, data)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb)
     ON CONFLICT (id) ${onConflict}`,
    [
      c.id,
      name,
      str(c.registrationNumber ?? c.registration_id) || null,
      str(c.department) || 'Geral',
      str(c.sector),
      str(c.unit),
      // Tratar campo role: se estiver vazio usar null
      (() => {
        const roleValue = c.role ?? c.position;
        const trimmed = str(roleValue);
        return trimmed === '' ? null : (roleValue || null);
      })(),
      str(c.corporateEmail ?? c.email),
      str(c.contactPhone ?? c.phone),
      c.status ? c.status !== 'Desligado' : c.active !== false,
      JSON.stringify(c),
    ]
  );
}

async function upsertLine(q: Queryable, l: any, overwrite = true) {
  const phone = str(l.phoneNumber);
  if (!phone) throw new HttpError(400, 'O número da linha telefônica é obrigatório.');
  const onConflict = overwrite
    ? `DO UPDATE SET phone_number = EXCLUDED.phone_number, operator = EXCLUDED.operator, account_number = EXCLUDED.account_number,
         plan_name = EXCLUDED.plan_name, monthly_cost = EXCLUDED.monthly_cost, status = EXCLUDED.status,
         current_device_id = EXCLUDED.current_device_id, current_collaborator_id = EXCLUDED.current_collaborator_id,
         notes = EXCLUDED.notes, data = EXCLUDED.data, updated_at = CURRENT_TIMESTAMP`
    : 'DO NOTHING';
  await q.query(
    `INSERT INTO phone_lines (id, phone_number, operator, account_number, plan_name, monthly_cost, status, current_device_id, current_collaborator_id, notes, data)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb)
     ON CONFLICT (id) ${onConflict}`,
    [
      l.id,
      phone,
      str(l.carrier ?? l.operator) || 'Vivo',
      str(l.accountNumber),
      str(l.planName),
      l.monthlyCost === undefined || l.monthlyCost === null || l.monthlyCost === '' ? null : num(l.monthlyCost),
      str(l.status) || (await getCatalogsFromDb(q)).lineStatuses.find((item) => item.id === 'line-status-available')?.name || 'Disponível',
      str(l.associatedDeviceId),
      str(l.currentCollaboratorId),
      str(l.notes),
      JSON.stringify(l),
    ]
  );
}

async function upsertDevice(q: Queryable, d: any, overwrite = true) {
  const tag = str(d.assetTag ?? d.tag);
  if (!tag) throw new HttpError(400, 'O identificador do ativo (assetTag) é obrigatório.');
  const model = str(d.model);
  if (!model) throw new HttpError(400, `O modelo do aparelho ${tag} é obrigatório.`);
  const onConflict = overwrite
    ? `DO UPDATE SET tag = EXCLUDED.tag, brand = EXCLUDED.brand, model = EXCLUDED.model, imei_1 = EXCLUDED.imei_1,
         imei_2 = EXCLUDED.imei_2, serial_number = EXCLUDED.serial_number, purchase_value = EXCLUDED.purchase_value,
         purchase_date = EXCLUDED.purchase_date, condition = EXCLUDED.condition, status = EXCLUDED.status,
         current_collaborator_id = EXCLUDED.current_collaborator_id, current_line_id = EXCLUDED.current_line_id,
         stock_custody_notes = EXCLUDED.stock_custody_notes, data = EXCLUDED.data, updated_at = CURRENT_TIMESTAMP`
    : 'DO NOTHING';
  await q.query(
    `INSERT INTO devices (id, tag, brand, model, imei_1, imei_2, serial_number, purchase_value, purchase_date, condition, status,
                          current_collaborator_id, current_line_id, stock_custody_notes, data)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15::jsonb)
     ON CONFLICT (id) ${onConflict}`,
    [
      d.id,
      tag,
      str(d.brand) || 'Samsung',
      model,
      str(d.imei1 ?? d.imei_1),
      str(d.imei2 ?? d.imei_2),
      str(d.serialNumber ?? d.serial_number),
      num(d.purchaseValue),
      str(d.purchaseDate),
      str(d.condition) || 'Novo',
      str(d.status) || (await getCatalogsFromDb(q)).deviceStatuses.find((item) => item.id === 'device-status-available')?.name || 'Disponível',
      str(d.currentCollaboratorId),
      str(d.associatedLineId ?? d.current_line_id),
      str(d.notes ?? d.stockCustodyNotes),
      JSON.stringify(d),
    ]
  );
}

const flowFromType = (type: any) =>
  String(type || 'entrega')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .slice(0, 50);

async function upsertMovement(q: Queryable, m: any, overwrite = true) {
  if (!str(m.deviceId)) throw new HttpError(400, 'A movimentação não informa o aparelho (deviceId).');
  const onConflict = overwrite
    ? `DO UPDATE SET batch_operation_id = EXCLUDED.batch_operation_id, flow_type = EXCLUDED.flow_type, device_id = EXCLUDED.device_id,
         device_tag = EXCLUDED.device_tag, device_model = EXCLUDED.device_model, device_imei = EXCLUDED.device_imei,
         origin_collaborator_id = EXCLUDED.origin_collaborator_id, origin_collaborator_name = EXCLUDED.origin_collaborator_name,
         destination_collaborator_id = EXCLUDED.destination_collaborator_id, destination_collaborator_name = EXCLUDED.destination_collaborator_name,
         movement_type = EXCLUDED.movement_type, movement_date = EXCLUDED.movement_date, operator_name = EXCLUDED.operator_name,
         condition_at_movement = EXCLUDED.condition_at_movement, accessories_returned = EXCLUDED.accessories_returned,
         reason = EXCLUDED.reason, document_term_id = EXCLUDED.document_term_id, stock_transit = EXCLUDED.stock_transit, data = EXCLUDED.data`
    : 'DO NOTHING';
  await q.query(
    `INSERT INTO movements (
        id, batch_operation_id, flow_type, device_id, device_tag, device_model, device_imei,
        origin_collaborator_id, origin_collaborator_name, destination_collaborator_id, destination_collaborator_name,
        movement_type, movement_date, operator_name, condition_at_movement, accessories_returned, reason, document_term_id,
        stock_transit, data
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20::jsonb)
     ON CONFLICT (id) ${onConflict}`,
    [
      m.id,
      str(m.batchOperationId),
      str(m.flowType) || flowFromType(m.type),
      m.deviceId,
      str(m.deviceTag),
      str(m.deviceName ?? m.deviceModel),
      str(m.imei),
      str(m.originCollaboratorId),
      str(m.originCollaboratorName),
      str(m.destinationCollaboratorId),
      str(m.destinationCollaboratorName),
      str(m.type) || 'Entrega',
      str(m.date) || todayISO(),
      str(m.registeredBy) || 'Gestor de Telefonia',
      str(m.conditionAtMovement),
      Array.isArray(m.accessoriesIncluded) ? m.accessoriesIncluded.map(String) : [],
      str(m.reason),
      str(m.documentId),
      !!m.stockTransit?.involved,
      JSON.stringify(m),
    ]
  );
}

async function upsertTerm(q: Queryable, t: any, overwrite = true) {
  // O PDF (base64) fica na coluna file_data e NUNCA vai para o JSONB "data",
  // para não trafegar em toda listagem de termos.
  const { fileData, ...termForJson } = t || {};
  const onConflict = overwrite
    ? `DO UPDATE SET type = EXCLUDED.type, collaborator_id = EXCLUDED.collaborator_id, collaborator_name = EXCLUDED.collaborator_name,
         device_id = EXCLUDED.device_id, device_tag = EXCLUDED.device_tag, device_model = EXCLUDED.device_model,
         phone_line_number = EXCLUDED.phone_line_number, generation_date = EXCLUDED.generation_date,
         signed_status = EXCLUDED.signed_status, file_name = EXCLUDED.file_name, notes = EXCLUDED.notes, data = EXCLUDED.data,
         file_data = COALESCE(NULLIF(EXCLUDED.file_data, ''), terms_documents.file_data)`
    : 'DO NOTHING';
  await q.query(
    `INSERT INTO terms_documents (id, term_number, type, collaborator_id, collaborator_name, device_id, device_tag, device_model,
                                  phone_line_number, generation_date, signed_status, file_name, notes, data, file_data)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb, $15)
     ON CONFLICT (id) ${onConflict}`,
    [
      t.id,
      str(t.code ?? t.termNumber) || `TERMO-${t.id}`,
      str(t.type) || 'Termo de Entrega',
      str(t.collaboratorId),
      str(t.collaboratorName),
      str(t.deviceId),
      str(t.deviceTag),
      str(t.deviceModel),
      str(t.phoneNumber),
      str(t.date) || todayISO(),
      str(t.status) || 'Pendente',
      str(t.fileName),
      str(t.notes),
      JSON.stringify(termForJson),
      str(fileData),
    ]
  );
}

async function insertAudit(q: Queryable, a: any) {
  const parsed = a.timestamp ? new Date(a.timestamp) : new Date();
  const ts = isNaN(parsed.getTime()) ? new Date() : parsed;
  await q.query(
    `INSERT INTO audit_logs (id, action, entity_type, entity_id, entity_label, details, user_name, timestamp)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (id) DO NOTHING`,
    [
      a.id,
      str(a.action) || 'OPERAÇÃO',
      str(a.entityType) || 'Geral',
      str(a.entityId),
      str(a.entityLabel),
      a.details ?? null,
      str(a.user) || 'Operador',
      ts,
    ]
  );
}

const CATALOG_TYPES = ['departments', 'sectors', 'models', 'brands', 'units', 'accessories', 'lineStatuses', 'deviceStatuses'] as const;
type CatalogType = typeof CATALOG_TYPES[number];
const REQUIRED_STATUS_IDS: Partial<Record<CatalogType, string[]>> = {
  lineStatuses: ['line-status-available', 'line-status-in-use'],
  deviceStatuses: ['device-status-available', 'device-status-in-use'],
};
type CatalogList = Array<{ id: string; name: string }>;
type CatalogRecord = Record<CatalogType, CatalogList>;

const initialCatalogValues: Record<'departments' | 'sectors', string[]> = {
  departments: ['Administrativo', 'Comercial', 'Diretoria', 'Financeiro', 'Industrial', 'Logística', 'Contábil'],
  sectors: ['Administrativo', 'Contabilidade', 'TI', 'Comercial', 'Trade', 'Vendas', 'Diretoria', 'Financeiro', 'Industrial', 'Manutenção', 'Produção', 'Qualidade', 'Suprimentos', 'Logística', 'Transportes', 'Expedição'],
};
const initialAccessories = [
  'Carregador Original', 'Cabo USB-C / Lightning', 'Capa Protetora Anti-Impacto',
  'Película de Vidro Aplicada', 'Chave Ejetora de Chip (SIM)', 'Embalagem / Caixa Original', 'Fone de Ouvido Corporativo',
];
const initialLineStatuses = [
  { id: 'line-status-available', name: 'Disponível' },
  { id: 'line-status-in-use', name: 'Em Uso' },
];
const initialDeviceStatuses = [
  { id: 'device-status-available', name: 'Disponível' },
  { id: 'device-status-in-use', name: 'Em uso' },
  { id: 'device-status-awaiting-evaluation', name: 'Aguardando avaliação' },
  { id: 'device-status-maintenance', name: 'Em manutenção' },
  { id: 'device-status-reserved', name: 'Reservado' },
  { id: 'device-status-awaiting-disposal', name: 'Aguardando baixa patrimonial' },
  { id: 'device-status-disposed', name: 'Baixado' },
  { id: 'device-status-missing', name: 'Extraviado' },
];

const uniqueCatalogItems = (type: CatalogType, names: string[]): CatalogList =>
  Array.from(new Set(names.map((name) => String(name || '').trim()).filter(Boolean)))
    .map((name, index) => ({ id: `catalog-${type}-${index + 1}`, name }));

async function getCatalogsFromDb(q: Queryable): Promise<CatalogRecord> {
  const existing = await q.query('SELECT catalogs FROM system_catalogs WHERE id = $1', ['global']);
  if (existing.rows[0]?.catalogs) {
    const saved = existing.rows[0].catalogs as Partial<CatalogRecord>;
    if (!Array.isArray(saved.accessories) || !Array.isArray(saved.lineStatuses) || !Array.isArray(saved.deviceStatuses)) {
      const migrated = {
        ...saved,
        accessories: saved.accessories || uniqueCatalogItems('accessories', initialAccessories),
        lineStatuses: saved.lineStatuses || initialLineStatuses,
        deviceStatuses: saved.deviceStatuses || initialDeviceStatuses,
      } as CatalogRecord;
      await q.query('UPDATE system_catalogs SET catalogs = $1::jsonb, updated_at = CURRENT_TIMESTAMP WHERE id = $2', [JSON.stringify(migrated), 'global']);
      return migrated;
    }
    return saved as CatalogRecord;
  }

  const [brands, models] = await Promise.all([
    q.query('SELECT DISTINCT brand AS name FROM devices WHERE BTRIM(COALESCE(brand, \'\')) <> \'\' ORDER BY name'),
    q.query('SELECT DISTINCT model AS name FROM devices WHERE BTRIM(COALESCE(model, \'\')) <> \'\' ORDER BY name'),
  ]);
  const initial = {
    departments: uniqueCatalogItems('departments', initialCatalogValues.departments),
    sectors: uniqueCatalogItems('sectors', initialCatalogValues.sectors),
    brands: uniqueCatalogItems('brands', brands.rows.map((row: any) => row.name)),
    models: uniqueCatalogItems('models', models.rows.map((row: any) => row.name)),
    units: [],
    accessories: uniqueCatalogItems('accessories', initialAccessories),
    lineStatuses: initialLineStatuses,
    deviceStatuses: initialDeviceStatuses,
  } satisfies CatalogRecord;
  await q.query(
    `INSERT INTO system_catalogs (id, catalogs) VALUES ($1, $2::jsonb) ON CONFLICT (id) DO NOTHING`,
    ['global', JSON.stringify(initial)]
  );
  const saved = await q.query('SELECT catalogs FROM system_catalogs WHERE id = $1', ['global']);
  return saved.rows[0].catalogs as CatalogRecord;
}

const catalogReferenceTables: Record<CatalogType, Array<{ table: string; condition: string }>> = {
  departments: [
    { table: 'collaborators', condition: `department = $1 OR data->>'department' = $1` },
    { table: 'devices', condition: `data->>'currentDepartment' = $1` },
    { table: 'phone_lines', condition: `data->>'department' = $1` },
  ],
  sectors: [
    { table: 'collaborators', condition: `data->>'sector' = $1` },
    { table: 'devices', condition: `data->>'sector' = $1` },
  ],
  models: [
    { table: 'devices', condition: `model = $1 OR data->>'model' = $1` },
    { table: 'phone_lines', condition: `data->>'associatedDeviceModel' = $1` },
  ],
  brands: [{ table: 'devices', condition: `brand = $1 OR data->>'brand' = $1` }],
  units: [
    { table: 'collaborators', condition: `data->>'unit' = $1` },
    { table: 'devices', condition: `data->>'unit' = $1` },
    { table: 'phone_lines', condition: `data->>'unit' = $1` },
  ],
    accessories: [
      { table: 'movements', condition: `$1 = ANY(COALESCE(accessories_returned, ARRAY[]::text[])) OR data->'accessoriesIncluded' @> jsonb_build_array($1::text)` },
      { table: 'terms_documents', condition: `data->'accessoriesList' @> jsonb_build_array($1::text)` },
    ],
  lineStatuses: [
    { table: 'phone_lines', condition: `status = $1 OR data->>'status' = $1` },
    { table: 'movements', condition: `data->>'previousLineStatus' = $1 OR data->>'newLineStatus' = $1` },
  ],
  deviceStatuses: [
    { table: 'devices', condition: `status = $1 OR data->>'status' = $1` },
    { table: 'movements', condition: `data->>'previousDeviceStatus' = $1 OR data->>'newDeviceStatus' = $1 OR data->'stockTransit'->>'stockStatusAfter' = $1` },
    { table: 'movement_requests', condition: `data->>'destinationStatusAfterReturn' = $1 OR data->>'oldDestinationStatus' = $1` },
  ],
};

async function countCatalogReferences(q: Queryable, type: CatalogType, name: string): Promise<number> {
  let count = 0;
  for (const reference of catalogReferenceTables[type]) {
    const result = await q.query(`SELECT COUNT(*)::int AS count FROM ${reference.table} WHERE ${reference.condition}`, [name]);
    count += Number(result.rows[0]?.count || 0);
  }
  return count;
}

async function renameCatalogReferences(q: Queryable, type: CatalogType, oldName: string, newName: string): Promise<void> {
  const statements: Record<CatalogType, string[]> = {
    departments: [
      `UPDATE collaborators SET department = CASE WHEN department = $1 THEN $2 ELSE department END,
       data = jsonb_set(COALESCE(data, '{}'::jsonb), '{department}', to_jsonb($2::text), true)
       WHERE department = $1 OR data->>'department' = $1`,
      `UPDATE devices SET data = jsonb_set(COALESCE(data, '{}'::jsonb), '{currentDepartment}', to_jsonb($2::text), true) WHERE data->>'currentDepartment' = $1`,
      `UPDATE phone_lines SET data = jsonb_set(COALESCE(data, '{}'::jsonb), '{department}', to_jsonb($2::text), true) WHERE data->>'department' = $1`,
    ],
    sectors: [
      `UPDATE collaborators SET data = jsonb_set(COALESCE(data, '{}'::jsonb), '{sector}', to_jsonb($2::text), true) WHERE data->>'sector' = $1`,
      `UPDATE devices SET data = jsonb_set(COALESCE(data, '{}'::jsonb), '{sector}', to_jsonb($2::text), true) WHERE data->>'sector' = $1`,
    ],
    models: [
      `UPDATE devices SET model = CASE WHEN model = $1 THEN $2 ELSE model END,
       data = jsonb_set(COALESCE(data, '{}'::jsonb), '{model}', to_jsonb($2::text), true) WHERE model = $1 OR data->>'model' = $1`,
      `UPDATE phone_lines SET data = jsonb_set(COALESCE(data, '{}'::jsonb), '{associatedDeviceModel}', to_jsonb($2::text), true) WHERE data->>'associatedDeviceModel' = $1`,
    ],
    brands: [`UPDATE devices SET brand = CASE WHEN brand = $1 THEN $2 ELSE brand END,
      data = jsonb_set(COALESCE(data, '{}'::jsonb), '{brand}', to_jsonb($2::text), true) WHERE brand = $1 OR data->>'brand' = $1`],
    units: [
      `UPDATE collaborators SET data = jsonb_set(COALESCE(data, '{}'::jsonb), '{unit}', to_jsonb($2::text), true) WHERE data->>'unit' = $1`,
      `UPDATE devices SET data = jsonb_set(COALESCE(data, '{}'::jsonb), '{unit}', to_jsonb($2::text), true) WHERE data->>'unit' = $1`,
      `UPDATE phone_lines SET data = jsonb_set(COALESCE(data, '{}'::jsonb), '{unit}', to_jsonb($2::text), true) WHERE data->>'unit' = $1`,
    ],
    accessories: [
      `UPDATE movements
       SET accessories_returned = array_replace(accessories_returned, $1, $2),
           data = jsonb_set(COALESCE(data, '{}'::jsonb), '{accessoriesIncluded}',
             (SELECT COALESCE(jsonb_agg(to_jsonb(CASE WHEN value = $1 THEN $2 ELSE value END)), '[]'::jsonb)
              FROM jsonb_array_elements_text(COALESCE(data->'accessoriesIncluded', '[]'::jsonb)) AS item(value)), true)
       WHERE $1 = ANY(COALESCE(accessories_returned, ARRAY[]::text[])) OR data->'accessoriesIncluded' @> jsonb_build_array($1::text)`,
      `UPDATE terms_documents
       SET data = jsonb_set(COALESCE(data, '{}'::jsonb), '{accessoriesList}',
         (SELECT COALESCE(jsonb_agg(to_jsonb(CASE WHEN value = $1 THEN $2 ELSE value END)), '[]'::jsonb)
          FROM jsonb_array_elements_text(COALESCE(data->'accessoriesList', '[]'::jsonb)) AS item(value)), true)
       WHERE data->'accessoriesList' @> jsonb_build_array($1::text)`,
    ],
    lineStatuses: [
      `UPDATE phone_lines SET status = CASE WHEN status = $1 THEN $2 ELSE status END,
       data = CASE WHEN data->>'status' = $1 THEN jsonb_set(COALESCE(data, '{}'::jsonb), '{status}', to_jsonb($2::text), true) ELSE COALESCE(data, '{}'::jsonb) END
       WHERE status = $1 OR data->>'status' = $1`,
      `UPDATE movements SET data = jsonb_set(jsonb_set(COALESCE(data, '{}'::jsonb), '{previousLineStatus}',
       CASE WHEN data->>'previousLineStatus' = $1 THEN to_jsonb($2::text) ELSE COALESCE(data->'previousLineStatus', 'null'::jsonb) END, true),
       '{newLineStatus}', CASE WHEN data->>'newLineStatus' = $1 THEN to_jsonb($2::text) ELSE COALESCE(data->'newLineStatus', 'null'::jsonb) END, true)
       WHERE data->>'previousLineStatus' = $1 OR data->>'newLineStatus' = $1`,
    ],
    deviceStatuses: [
      `UPDATE devices SET status = CASE WHEN status = $1 THEN $2 ELSE status END,
       data = CASE WHEN data->>'status' = $1 THEN jsonb_set(COALESCE(data, '{}'::jsonb), '{status}', to_jsonb($2::text), true) ELSE COALESCE(data, '{}'::jsonb) END
       WHERE status = $1 OR data->>'status' = $1`,
      `UPDATE movements SET data = jsonb_set(jsonb_set(jsonb_set(COALESCE(data, '{}'::jsonb), '{previousDeviceStatus}',
       CASE WHEN data->>'previousDeviceStatus' = $1 THEN to_jsonb($2::text) ELSE COALESCE(data->'previousDeviceStatus', 'null'::jsonb) END, true),
       '{newDeviceStatus}', CASE WHEN data->>'newDeviceStatus' = $1 THEN to_jsonb($2::text) ELSE COALESCE(data->'newDeviceStatus', 'null'::jsonb) END, true),
       '{stockTransit,stockStatusAfter}', CASE WHEN data->'stockTransit'->>'stockStatusAfter' = $1 THEN to_jsonb($2::text) ELSE COALESCE(data->'stockTransit'->'stockStatusAfter', 'null'::jsonb) END, true)
       WHERE data->>'previousDeviceStatus' = $1 OR data->>'newDeviceStatus' = $1 OR data->'stockTransit'->>'stockStatusAfter' = $1`,
      `UPDATE movement_requests SET data = jsonb_set(jsonb_set(COALESCE(data, '{}'::jsonb), '{destinationStatusAfterReturn}',
       CASE WHEN data->>'destinationStatusAfterReturn' = $1 THEN to_jsonb($2::text) ELSE COALESCE(data->'destinationStatusAfterReturn', 'null'::jsonb) END, true),
       '{oldDestinationStatus}', CASE WHEN data->>'oldDestinationStatus' = $1 THEN to_jsonb($2::text) ELSE COALESCE(data->'oldDestinationStatus', 'null'::jsonb) END, true)
       WHERE data->>'destinationStatusAfterReturn' = $1 OR data->>'oldDestinationStatus' = $1`,
    ],
  };
  for (const statement of statements[type]) await q.query(statement, [oldName, newName]);
}

app.get('/api/catalogs', requireReadAccess, route(async (_req, res) => {
  if (pool && isDbConnected) {
    const catalogs = await getCatalogsFromDb(pool);
    return res.json({ success: true, data: catalogs });
  }
  if (!memoryStore.catalogs) {
    memoryStore.catalogs = {
      departments: uniqueCatalogItems('departments', initialCatalogValues.departments),
      sectors: uniqueCatalogItems('sectors', initialCatalogValues.sectors),
      brands: uniqueCatalogItems('brands', memoryStore.devices.map((device: any) => device.brand)),
      models: uniqueCatalogItems('models', memoryStore.devices.map((device: any) => device.model)),
      units: [],
      accessories: uniqueCatalogItems('accessories', initialAccessories),
      lineStatuses: initialLineStatuses,
      deviceStatuses: initialDeviceStatuses,
    };
  }
  return res.json({ success: true, data: memoryStore.catalogs });
}));

app.put('/api/catalogs/:type', jsonBodyValidator('catalogs'), requirePermission('configuracoes'), route(async (req, res) => {
  const type = req.params.type as CatalogType;
  if (!CATALOG_TYPES.includes(type)) throw new HttpError(404, 'Lista de cadastro não encontrada.');
  const rawItems = req.body?.items;
  if (!Array.isArray(rawItems)) throw new HttpError(400, 'Informe a lista de itens.');
  const items: CatalogList = rawItems.map((item: any) => ({ id: str(item?.id) || '', name: str(item?.name) || '' }));
  if (items.some((item) => !item.id || !item.name)) throw new HttpError(400, 'O nome de cada item é obrigatório.');
  const normalizedNames = items.map((item) => item.name.trim().toLocaleLowerCase('pt-BR'));
  if (new Set(normalizedNames).size !== normalizedNames.length) throw new HttpError(409, 'Já existe um item com esse nome nesta lista.');

  if (pool && isDbConnected) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const current = await getCatalogsFromDb(client);
      const currentItems = current[type] || [];
      const nextIds = new Set(items.map((item) => item.id));
      for (const removed of currentItems.filter((item) => !nextIds.has(item.id))) {
        if (REQUIRED_STATUS_IDS[type]?.includes(removed.id)) throw new HttpError(409, `O status operacional "${removed.name}" é obrigatório e não pode ser excluído.`);
        const inUse = await countCatalogReferences(client, type, removed.name);
        if (inUse > 0) throw new HttpError(409, `Não é possível excluir "${removed.name}": está em uso por ${inUse} registro(s).`);
      }
      for (const item of items) {
        const previous = currentItems.find((existing) => existing.id === item.id);
        if (previous && previous.name !== item.name) {
          await renameCatalogReferences(client, type, previous.name, item.name);
        }
      }
      const updated = { ...current, [type]: items } as CatalogRecord;
      await client.query(`UPDATE system_catalogs SET catalogs = $1::jsonb, updated_at = CURRENT_TIMESTAMP WHERE id = $2`, [JSON.stringify(updated), 'global']);
      await client.query('COMMIT');
      return res.json({ success: true, data: updated });
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  const current = memoryStore.catalogs;
  if (!current) throw new HttpError(503, 'Cadastros ainda não foram inicializados.');
  const currentItems = current[type] || [];
  const nextIds = new Set(items.map((item) => item.id));
  for (const removed of currentItems.filter((item) => !nextIds.has(item.id))) {
    if (REQUIRED_STATUS_IDS[type]?.includes(removed.id)) throw new HttpError(409, `O status operacional "${removed.name}" é obrigatório e não pode ser excluído.`);
    const refs = type === 'departments'
      ? memoryStore.collaborators.filter((item: any) => item.department === removed.name).length + memoryStore.devices.filter((item: any) => item.currentDepartment === removed.name).length + memoryStore.lines.filter((item: any) => item.department === removed.name).length
      : type === 'sectors'
      ? memoryStore.collaborators.filter((item: any) => item.sector === removed.name).length + memoryStore.devices.filter((item: any) => item.sector === removed.name).length
      : type === 'models'
      ? memoryStore.devices.filter((item: any) => item.model === removed.name).length + memoryStore.lines.filter((item: any) => item.associatedDeviceModel === removed.name).length
      : type === 'brands'
      ? memoryStore.devices.filter((item: any) => item.brand === removed.name).length
      : type === 'units'
      ? memoryStore.collaborators.filter((item: any) => item.unit === removed.name).length + memoryStore.devices.filter((item: any) => item.unit === removed.name).length + memoryStore.lines.filter((item: any) => item.unit === removed.name).length
      : type === 'lineStatuses'
      ? memoryStore.lines.filter((item: any) => item.status === removed.name).length + memoryStore.movements.filter((item: any) => item.previousLineStatus === removed.name || item.newLineStatus === removed.name).length
      : type === 'deviceStatuses'
      ? memoryStore.devices.filter((item: any) => item.status === removed.name).length + memoryStore.movements.filter((item: any) => item.previousDeviceStatus === removed.name || item.newDeviceStatus === removed.name || item.stockTransit?.stockStatusAfter === removed.name).length + memoryStore.requests.filter((item: any) => item.data?.destinationStatusAfterReturn === removed.name || item.data?.oldDestinationStatus === removed.name).length
      : memoryStore.movements.filter((item: any) => item.accessoriesIncluded?.includes(removed.name)).length + memoryStore.terms.filter((item: any) => item.accessoriesList?.includes(removed.name)).length;
    if (refs > 0) throw new HttpError(409, `Não é possível excluir "${removed.name}": está em uso por ${refs} registro(s).`);
  }
  const renames = currentItems.flatMap((old) => {
    const next = items.find((item) => item.id === old.id);
    return next && next.name !== old.name ? [{ oldName: old.name, newName: next.name }] : [];
  });
  for (const { oldName, newName } of renames) {
    const replace = (records: any[], field: string) => records.forEach((record) => { if (record[field] === oldName) record[field] = newName; });
    if (type === 'departments') { replace(memoryStore.collaborators, 'department'); replace(memoryStore.devices, 'currentDepartment'); replace(memoryStore.lines, 'department'); }
    else if (type === 'sectors') { replace(memoryStore.collaborators, 'sector'); replace(memoryStore.devices, 'sector'); }
    else if (type === 'models') { replace(memoryStore.devices, 'model'); replace(memoryStore.lines, 'associatedDeviceModel'); }
    else if (type === 'brands') replace(memoryStore.devices, 'brand');
    else if (type === 'units') { replace(memoryStore.collaborators, 'unit'); replace(memoryStore.devices, 'unit'); replace(memoryStore.lines, 'unit'); }
    else if (type === 'lineStatuses') {
      replace(memoryStore.lines, 'status');
      for (const movement of memoryStore.movements) {
        if (movement.previousLineStatus === oldName) movement.previousLineStatus = newName;
        if (movement.newLineStatus === oldName) movement.newLineStatus = newName;
      }
    } else if (type === 'deviceStatuses') {
      replace(memoryStore.devices, 'status');
      for (const movement of memoryStore.movements) {
        if (movement.previousDeviceStatus === oldName) movement.previousDeviceStatus = newName;
        if (movement.newDeviceStatus === oldName) movement.newDeviceStatus = newName;
        if (movement.stockTransit?.stockStatusAfter === oldName) movement.stockTransit.stockStatusAfter = newName;
      }
      for (const request of memoryStore.requests) {
        if (request.data?.destinationStatusAfterReturn === oldName) request.data.destinationStatusAfterReturn = newName;
        if (request.data?.oldDestinationStatus === oldName) request.data.oldDestinationStatus = newName;
      }
    }
    else {
      for (const movement of memoryStore.movements) if (Array.isArray(movement.accessoriesIncluded)) movement.accessoriesIncluded = movement.accessoriesIncluded.map((value: string) => value === oldName ? newName : value);
      for (const term of memoryStore.terms) if (Array.isArray(term.accessoriesList)) term.accessoriesList = term.accessoriesList.map((value: string) => value === oldName ? newName : value);
    }
  }
  memoryStore.catalogs = { ...current, [type]: items };
  return res.json({ success: true, data: memoryStore.catalogs });
}));

const ocsSettingsFile = path.join(BACKUP_DIR, '.ocs-url');
async function getOcsUrl(): Promise<string> {
  try { return (await fs.readFile(ocsSettingsFile, 'utf8')).trim(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return process.env.CS_API_URL || process.env.OCS_API_URL || '';
  }
}
type OcsConfig = {url: string; username: string; password: string};
const ocsConfigFile = path.join(BACKUP_DIR, '.ocs-config-v1');
function ocsKey() {
  const secret = process.env.OCS_ENCRYPTION_KEY || process.env.JWT_SECRET;
  if (!secret || Buffer.byteLength(secret) < 32) throw new Error('Configure uma chave persistente de pelo menos 32 bytes para o OCS.');
  return Buffer.from(hkdfSync('sha256', secret, 'iane-devices', 'ocs-credentials-v1', 32));
}
async function readOcsConfig(): Promise<OcsConfig> {
  let raw: string;
  try { raw = await fs.readFile(ocsConfigFile, 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return {url: await getOcsUrl(), username: '', password: ''};
  }
  const {url, sealed} = JSON.parse(raw);
  if (!sealed) return {url, username: '', password: ''};
  const bytes = Buffer.from(sealed, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', ocsKey(), bytes.subarray(0,12));
  decipher.setAAD(Buffer.from(url));
  decipher.setAuthTag(bytes.subarray(12,28));
  const credentials = JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString());
  return {url, username: credentials.username, password: credentials.password};
}
function sealOcsCredentials(config: OcsConfig) {
  if (!config.username) return null;
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', ocsKey(), iv);
  cipher.setAAD(Buffer.from(config.url));
  const data = Buffer.concat([cipher.update(JSON.stringify({username: config.username, password: config.password})), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64');
}
function publicOcsSettings(config: OcsConfig) {
  return {url: config.url, username: config.username, hasPassword: Boolean(config.password)};
}
async function resolveOcsInput(body: any, url: URL) {
  const saved = await readOcsConfig();
  const username = body.username ?? (saved.url === url.href ? saved.username : '');
  const password = body.password || (saved.url === url.href && saved.username === username ? saved.password : '');
  if (typeof username !== 'string' || typeof password !== 'string' || username.includes(':') || Boolean(username) !== Boolean(password)) return null;
  return {url: url.href, username, password};
}
function ocsAuthorization(config: OcsConfig) {
  return config.username ? 'Basic ' + Buffer.from(config.username + ':' + config.password).toString('base64') : undefined;
}
app.get('/api/settings/ocs', requireAdmin, route(async (_req, res) => {
  res.set('Cache-Control','no-store').json(publicOcsSettings(await readOcsConfig()));
}));
function parseOcsUrl(value: string) {
  let url: URL;
  try {
    url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error();
    return url;
  } catch {
    return null;
  }
}
app.put('/api/settings/ocs', requireAdmin, route(async (req, res) => {
  const url = parseOcsUrl(req.body.url);
  if (!url) return res.status(400).json({message: 'Informe uma URL HTTP ou HTTPS sem credenciais, parâmetros ou fragmentos.'});
  const config = await resolveOcsInput(req.body, url);
  if (!config) return res.status(400).json({message: 'Informe a senha do usuário para este endereço.'});
  const sealed = sealOcsCredentials(config);
  await fs.mkdir(BACKUP_DIR, {recursive: true});
  const temp = ocsConfigFile + '.' + randomBytes(12).toString('hex');
  await fs.writeFile(temp, JSON.stringify({url: config.url, sealed}), {mode: 0o600});
  await fs.rename(temp, ocsConfigFile);
  res.json(publicOcsSettings(config));
}));

app.get('/api/ocs/computers', requireReadAccess, route(async (req, res) => {
  const config = await readOcsConfig();
  const base = config.url;
  if (!base) return res.status(503).json({message: 'Configure OCS_API_URL no servidor.'});
  const start = Number(req.query.start ?? 0);
  if (!Number.isSafeInteger(start) || start < 0) return res.sendStatus(400);
  await queryOcs(res, base, start, 20, ocsAuthorization(config));
}));

function ocsPrimaryIp(computer: Record<string, any>): string | undefined {
  const reported = typeof computer.hardware?.IPADDR === 'string' ? computer.hardware.IPADDR.trim() : undefined;
  const networks = computer.networks;
  // Inventários antigos podem não trazer as interfaces; nesse caso preservamos o IP informado.
  if (!Array.isArray(networks) || networks.length === 0) return reported;
  const usableIp = (value: string) => {
    if (isIP(value) === 4) {
      const [first, second] = value.split('.').map(Number);
      return first > 0 && first !== 127 && first < 224 && !(first === 169 && second === 254);
    }
    return isIP(value) === 6 && !/^(::|::1|fe[89ab][0-9a-f]:|ff)/i.test(value);
  };
  const addresses = (value: unknown) => typeof value === 'string'
    ? value.split(/[\s,;]+/).filter(usableIp) : [];
  const virtual = /hyper[ -]?v|vethernet|virtual|vmware|vpn|\b(tap|tun|loopback|docker|bridge|bluetooth|teredo|isatap)\b|wireguard|wan miniport|wi-?fi direct/i;
  const disconnected = /\b(down|disconnected|disabled|desconectad[oa]|desativad[oa])\b|not connected|media disconnected/i;
  const connected = /^(up|connected|conectad[oa]|operational)$/i;
  const candidates = networks.flatMap(network => {
    if (!network || typeof network !== 'object' || virtual.test(`${network.DESCRIPTION || ''} ${network.TYPE || ''}`)
      || disconnected.test(String(network.STATUS || ''))) return [];
    const hasGateway = addresses(network.IPGATEWAY).length > 0;
    return addresses(network.IPADDRESS).map(ip => ({
      ip,
      score: (hasGateway ? 100 : 0) + (connected.test(String(network.STATUS || '').trim()) ? 10 : 0)
        + (isIP(ip) === 4 ? 2 : 0) + (ip === reported ? 1 : 0),
    }));
  });
  return candidates.sort((a, b) => b.score - a.score)[0]?.ip;
}

function hasOcsSoftwareName(entry: Record<string, unknown>) {
  const name = entry.NAME ?? entry.name;
  return typeof name === 'string' && name.trim().length > 0;
}

function ocsSoftwareRows(computer: Record<string, unknown>): Record<string, unknown>[] {
  // Algumas versões do OCS colocam os nomes resolvidos na chave vazia.
  const candidates = ['softwares', 'software', 'software_link', ''].map(key => {
    const source = computer[key];
    return Array.isArray(source)
      ? source.filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === 'object' && !Array.isArray(entry))
      : [];
  });
  return candidates.find(entries => entries.length > 0 && entries.every(hasOcsSoftwareName))
    || candidates.find(entries => entries.some(hasOcsSoftwareName))
    || candidates.find(entries => entries.length > 0) || [];
}

app.get('/api/ocs/computers/:id', requireReadAccess, route(async (req, res) => {
  if (!/^[1-9][0-9]*$/.test(req.params.id)) return res.status(400).json({message: 'ID OCS inválido.'});
  const config = await readOcsConfig();
  if (!config.url) return res.status(503).json({message: 'Configure a integração OCS em Configurações.'});
  const url = new URL('computer/' + req.params.id, config.url.replace(/\/?$/, '/'));
  const payload = await fetchOcs(url, ocsAuthorization(config));
  const computer = payload?.[req.params.id];
  if (!computer) return res.status(404).json({message: 'Computador não encontrado no OCS.'});
  if (!computer.hardware || String(computer.hardware.ID) !== req.params.id) {
    throw new HttpError(502, 'O OCS retornou detalhes inválidos para este computador.');
  }
  const user = (req as any).user;
  const allowRemote = user.role === 'admin' || user.permissions?.includes('all') || user.permissions?.includes('dispositivos_edit');
  const detail: OcsComputerDetail = {id: req.params.id, sections: {}, telemetry: ocsTelemetry(computer, Boolean(allowRemote))};
  let programs = ocsSoftwareRows(computer);
  if (programs.length && programs.some(entry => !hasOcsSoftwareName(entry))) {
    try {
      const softwareUrl = new URL('computer/' + req.params.id + '/software', config.url.replace(/\/?$/, '/'));
      const softwarePayload = await fetchOcs(softwareUrl, ocsAuthorization(config));
      const resolvedComputer = softwarePayload?.[req.params.id];
      if (!resolvedComputer || (resolvedComputer.hardware && String(resolvedComputer.hardware.ID) !== req.params.id)) {
        throw new Error('Resposta de programas inválida.');
      }
      const resolvedPrograms = ocsSoftwareRows(resolvedComputer);
      if (!resolvedPrograms.length || !resolvedPrograms.every(hasOcsSoftwareName)) throw new Error('Nomes ausentes no OCS.');
      programs = resolvedPrograms;
    } catch {
      detail.softwareWarning = 'O OCS não retornou todos os nomes dos programas. Tente novamente ou confira a seção de softwares na API do OCS.';
    }
  }
  for (const section of OCS_DETAIL_SECTIONS) {
    const source = section.id === 'softwares' ? programs : computer[section.id];
    const entries = Array.isArray(source) ? source : source ? [source] : [];
    detail.sections[section.id] = entries.map((entry: Record<string, unknown>) => {
      const record: OcsRecord = {};
      for (const field of Object.keys(section.fields)) {
        const value = section.id === 'hardware' && field === 'IPADDR' ? ocsPrimaryIp(computer)
          : section.id === 'softwares' ? entry?.[field] ?? entry?.[field.toLowerCase()] : entry?.[field];
        record[field] = typeof value === 'string' || typeof value === 'number' ? value : null;
      }
      return record;
    });
  }
  res.set('Cache-Control', 'no-store').json(detail);
}));

async function maintenanceSource() {
  const config = await readOcsConfig();
  if (!config.url) throw new HttpError(503, 'Configure a integração OCS em Configurações.');
  const canonical = new URL(config.url).href.replace(/\/+$/, '');
  return {config, sourceKey: createHash('sha256').update(canonical).digest('hex')};
}

const maintenanceColumns = `id, computer_id AS "computerId", performed_on AS "performedOn",
  technician, service, next_maintenance_on AS "nextMaintenanceOn", created_by AS "createdBy", created_at AS "createdAt"`;

app.get('/api/computers/:id/rustdesk', requirePermission('dispositivos_edit'), route(async (req, res) => {
  if (!/^[1-9][0-9]{0,49}$/.test(req.params.id)) return res.status(400).json({message: 'ID OCS inválido.'});
  const {sourceKey} = await maintenanceSource();
  const record = pool && isDbConnected
    ? (await pool.query(`SELECT rustdesk_id AS "rustdeskId", updated_by AS "updatedBy", updated_at AS "updatedAt"
      FROM public.computer_remote_access WHERE source_key = $1 AND computer_id = $2`, [sourceKey, req.params.id])).rows[0]
    : memoryStore.computerRemoteAccess.find(item => item.sourceKey === sourceKey && item.computerId === req.params.id);
  res.set('Cache-Control', 'no-store').json(record ? {rustdeskId: record.rustdeskId, updatedBy: record.updatedBy, updatedAt: record.updatedAt} : {rustdeskId: ''});
}));

app.put('/api/computers/:id/rustdesk', requirePermission('dispositivos_edit'), route(async (req, res) => {
  if (!/^[1-9][0-9]{0,49}$/.test(req.params.id)) return res.status(400).json({message: 'ID OCS inválido.'});
  const input = req.body?.rustdeskId;
  const rustdeskId = typeof input === 'string' && !input.trim() ? '' : normalizeRustDeskId(input);
  if (rustdeskId === null) return res.status(400).json({message: 'Informe um ID RustDesk válido, sem endereço, senha ou parâmetros.'});
  const {sourceKey, config} = await maintenanceSource();
  const payload = await fetchOcs(new URL('computer/' + req.params.id, config.url.replace(/\/?$/, '/')), ocsAuthorization(config));
  const hardware = payload?.[req.params.id]?.hardware;
  if (!hardware) return res.status(404).json({message: 'Computador não encontrado no OCS.'});
  if (String(hardware.ID) !== req.params.id) throw new HttpError(502, 'O OCS retornou detalhes inválidos para este computador.');
  const user = (req as any).user;
  const record: ComputerRemoteAccess = {rustdeskId, updatedBy: String(user.fullName || user.username).slice(0, 150), updatedAt: new Date().toISOString()};
  const audit = {id: 'aud_' + randomBytes(16).toString('hex'), action: 'VÍNCULO RUSTDESK', entityType: 'Computador',
    entityId: req.params.id, entityLabel: String(hardware.NAME || req.params.id).slice(0, 150),
    details: rustdeskId ? 'ID RustDesk vinculado no IANE.' : 'Uso do ID RustDesk coletado pelo OCS restaurado.',
    user: record.updatedBy, timestamp: record.updatedAt};
  if (pool && isDbConnected) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`INSERT INTO public.computer_remote_access (id, source_key, computer_id, rustdesk_id, updated_by, updated_at)
        VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (source_key, computer_id) DO UPDATE
        SET rustdesk_id = EXCLUDED.rustdesk_id, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at`,
      [createHash('sha256').update(sourceKey + ':' + req.params.id).digest('hex'), sourceKey, req.params.id, rustdeskId, record.updatedBy, record.updatedAt]);
      await insertAudit(client, audit);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally { client.release(); }
  } else {
    const index = memoryStore.computerRemoteAccess.findIndex(item => item.sourceKey === sourceKey && item.computerId === req.params.id);
    const stored = {...record, sourceKey, computerId: req.params.id};
    if (index === -1) memoryStore.computerRemoteAccess.push(stored);
    else memoryStore.computerRemoteAccess[index] = stored;
    memoryStore.auditLogs.unshift(audit);
  }
  res.set('Cache-Control', 'no-store').json(record);
}));

function validMaintenanceDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + 'T00:00:00Z');
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

app.get('/api/computers/:id/maintenances', requirePermission('dispositivos'), route(async (req, res) => {
  if (!/^[1-9][0-9]{0,49}$/.test(req.params.id)) return res.status(400).json({message: 'ID OCS inválido.'});
  const {sourceKey} = await maintenanceSource();
  const records = pool && isDbConnected
    ? (await pool.query(`SELECT ${maintenanceColumns} FROM computer_maintenances
        WHERE source_key = $1 AND computer_id = $2 ORDER BY performed_on DESC, created_at DESC, id DESC`, [sourceKey, req.params.id])).rows
    : memoryStore.computerMaintenances.filter(record => record.sourceKey === sourceKey && record.computerId === req.params.id)
      .sort((a, b) => b.performedOn.localeCompare(a.performedOn) || b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
      .map(({sourceKey: _sourceKey, ...record}) => record);
  res.set('Cache-Control', 'no-store').json(records);
}));

app.post('/api/computers/:id/maintenances', requirePermission('dispositivos_edit'), route(async (req, res) => {
  if (!/^[1-9][0-9]{0,49}$/.test(req.params.id)) return res.status(400).json({message: 'ID OCS inválido.'});
  const {performedOn, technician, service, nextMaintenanceOn} = req.body || {};
  if (!validMaintenanceDate(performedOn) || !validMaintenanceDate(nextMaintenanceOn)
    || nextMaintenanceOn < performedOn || typeof technician !== 'string' || !technician.trim() || technician.trim().length > 150
    || typeof service !== 'string' || !service.trim() || service.trim().length > 5000) {
    return res.status(400).json({message: 'Informe datas válidas, técnico e serviço realizado. A próxima manutenção deve ser igual ou posterior à data realizada.'});
  }
  const {config, sourceKey} = await maintenanceSource();
  const payload = await fetchOcs(new URL('computer/' + req.params.id, config.url.replace(/\/?$/, '/')), ocsAuthorization(config));
  const hardware = payload?.[req.params.id]?.hardware;
  if (!hardware) return res.status(404).json({message: 'Computador não encontrado no OCS.'});
  if (String(hardware.ID) !== req.params.id) throw new HttpError(502, 'O OCS retornou detalhes inválidos para este computador.');
  const user = (req as any).user;
  const record: PreventiveMaintenance = {
    id: 'mnt_' + randomBytes(16).toString('hex'), computerId: req.params.id,
    performedOn, technician: technician.trim(), service: service.trim(), nextMaintenanceOn,
    createdBy: String(user.fullName || user.username).slice(0, 150), createdAt: new Date().toISOString(),
  };
  const audit = {id: 'aud_' + randomBytes(16).toString('hex'), action: 'MANUTENÇÃO PREVENTIVA', entityType: 'Computador',
    entityId: req.params.id, entityLabel: String(hardware.NAME || req.params.id).slice(0, 150),
    details: `Preventiva em ${performedOn}; técnico: ${record.technician}; próxima: ${nextMaintenanceOn}.`,
    user: record.createdBy, timestamp: record.createdAt};
  if (pool && isDbConnected) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`INSERT INTO computer_maintenances
        (id, source_key, computer_id, performed_on, technician, service, next_maintenance_on, created_by, created_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [record.id, sourceKey, record.computerId, record.performedOn, record.technician, record.service,
        record.nextMaintenanceOn, record.createdBy, record.createdAt]);
      await insertAudit(client, audit);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally { client.release(); }
  } else {
    memoryStore.computerMaintenances.push({...record, sourceKey});
    memoryStore.auditLogs.unshift(audit);
  }
  res.status(201).set('Cache-Control', 'no-store').json(record);
}));

app.post('/api/settings/ocs/test', requireAdmin, route(async (req, res) => {
  const url = parseOcsUrl(req.body.url);
  if (!url) return res.status(400).json({message: 'Informe uma URL HTTP ou HTTPS sem credenciais, parâmetros ou fragmentos.'});
  const config = await resolveOcsInput(req.body, url);
  if (!config) return res.status(400).json({message: 'Informe a senha do usuário para este endereço.'});
  await queryOcs(res, url.href, 0, 1, ocsAuthorization(config));
}));

async function fetchOcs(url: URL, authorization?: string) {
  const headers: Record<string, string> = {Accept: 'application/json'};
  if (authorization) headers.Authorization = authorization;
  else if (process.env.OCS_AUTHORIZATION && (process.env.OCS_API_URL || process.env.CS_API_URL)
    && url.origin === new URL(process.env.OCS_API_URL || process.env.CS_API_URL!).origin) {
    headers.Authorization = process.env.OCS_AUTHORIZATION;
  }
  let response: globalThis.Response;
  try {
    response = await fetch(url, {headers, redirect: 'error', signal: AbortSignal.timeout(8000)});
  } catch {
    throw new HttpError(502, 'Falha ao consultar o OCS. Confira o endereço e a conexão.');
  }
  if (!response.ok) throw new HttpError(502, 'OCS retornou HTTP ' + response.status);
  try {
    let payload = await response.json();
    if (typeof payload === 'string') payload = JSON.parse(payload);
    if (payload !== null && typeof payload !== 'object') throw new Error();
    return payload;
  } catch {
    throw new HttpError(502, 'O OCS retornou um formato de inventário inválido.');
  }
}

async function queryOcs(res: Response, base: string, start: number, limit: number, authorization?: string) {
  try {
    const url = new URL('computers', base.replace(/\/?$/, '/'));
    url.searchParams.set('start', String(start));
    url.searchParams.set('limit', String(limit));
    const payload = await fetchOcs(url, authorization);
    const rows = Object.values(payload ?? {}).map((entry: any) => {
      const hardware = entry.hardware;
      if (!hardware?.ID) throw new Error();
      return {id: String(hardware.ID), name: hardware.NAME,
        user: typeof hardware.USERID === 'string' ? hardware.USERID.trim() : '',
        os: hardware.OSNAME, ip: ocsPrimaryIp(entry)};
    });
    res.json(limit === 1 ? {success: true, empty: rows.length === 0} : rows);
  } catch (error) {
    res.status(502).json({message: error instanceof HttpError ? error.message : 'Falha ao consultar o OCS. Confira endereço, conexão e formato da resposta.'});
  }
}

app.get('/api/devices', requireReadAccess, route(async (_req, res) => {
  if (pool && isDbConnected) {
    const result = await pool.query(`
      SELECT
        d.id, d.tag as "assetTag", d.brand, d.model, d.imei_1 as "imei1", d.imei_2 as "imei2",
        d.serial_number as "serialNumber", d.purchase_value as "purchaseValue",
        d.purchase_date as "purchaseDate", d.condition, d.status,
        d.current_collaborator_id as "currentCollaboratorId",
        c.name as "currentCollaboratorName",
        d.current_line_id as "associatedLineId",
        l.phone_number as "associatedPhoneNumber",
        d.stock_custody_notes as "notes",
        d.created_at as "createdAt", d.updated_at as "updatedAt",
        d.data
      FROM devices d
      LEFT JOIN collaborators c ON d.current_collaborator_id = c.id
      LEFT JOIN phone_lines l ON d.current_line_id = l.id
      ORDER BY d.tag ASC
    `);
    return res.json({ success: true, data: result.rows.map(mergeRow) });
  }
  res.json({ success: true, data: memoryStore.devices });
}));

app.post('/api/devices', jsonBodyValidator('devices'), requirePermission('dispositivos_edit'), route(async (req, res) => {
  const d = withId(req.body, 'dev');

  if (pool && isDbConnected) {
    await upsertDevice(pool, d);
    return res.status(201).json({ success: true, data: d });
  }

  // Fallback (somente com ALLOW_MEMORY_FALLBACK=true)
  const existingIndex = memoryStore.devices.findIndex(x => x.id === d.id);
  if (existingIndex >= 0) {
    memoryStore.devices[existingIndex] = { ...memoryStore.devices[existingIndex], ...d };
  } else {
    memoryStore.devices.push(d);
  }
  res.status(201).json({ success: true, data: d });
}));

app.delete('/api/devices/:id', requirePermission('dispositivos_edit'), async (req, res) => {
  // Exclusão de aparelho é exclusiva do Super Admin (validado também na interface).
  if ((req as any).user?.role !== 'admin') {
    return res.status(403).json({ success: false, message: 'Apenas o Super Admin pode remover aparelhos.' });
  }
  const { id } = req.params;
  if (pool && isDbConnected) {
    try {
      await pool.query('DELETE FROM devices WHERE id = $1', [id]);
      return res.json({ success: true, message: 'Dispositivo excluído.' });
    } catch (err: any) {
      throw err;
    }
  }
  memoryStore.devices = memoryStore.devices.filter(d => d.id !== id);
  res.json({ success: true, message: 'Dispositivo excluído.' });
});

// ----------------------------------------------------------------------------
// QR Code / Relatório Web de Dispositivo (etiqueta para impressão)
// ----------------------------------------------------------------------------

// Links públicos do QR Code não expõem o id/tag real do aparelho: o id é cifrado
// com AES-256-GCM. Em produção, defina REPORT_TOKEN_SECRET para manter as etiquetas
// válidas mesmo após a rotação do JWT_SECRET.
const REPORT_TOKEN_KEY = createHash('sha256')
  .update(`report-link:${process.env.REPORT_TOKEN_SECRET || EFFECTIVE_JWT_SECRET}`)
  .digest();

function encryptReportId(id: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', REPORT_TOKEN_KEY, iv);
  const encrypted = Buffer.concat([cipher.update(id, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64url');
}

function decryptReportId(token: string): string | null {
  try {
    const raw = Buffer.from(token, 'base64url');
    if (raw.length <= 28) return null;
    const decipher = createDecipheriv('aes-256-gcm', REPORT_TOKEN_KEY, raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

// Retorna a URL do relatório público do dispositivo para geração do QR Code.
app.get('/api/devices/:id/qr-url', requireReadAccess, route(async (req, res) => {
  const { id } = req.params;
  const baseUrl = (process.env.APP_BASE_URL || 'http://app.telefonia.local').replace(/\/$/, '');
  const reportUrl = `${baseUrl}/report/d/${encryptReportId(id)}`;
  res.json({ success: true, data: { reportUrl, qrUrl: reportUrl } });
}));

// Página pública de relatório do dispositivo (acessível via QR Code, sem login).
// A rota antiga (/report/device/:id) é mantida para etiquetas já impressas.
app.get(['/report/device/:id', '/report/d/:token'], async (req, res) => {
  const legacyId = req.params.id;
  const id = legacyId || decryptReportId(req.params.token || '');

  if (!id) {
    res.status(404).send('<!DOCTYPE html><html lang="pt-BR"><head><meta charset="UTF-8"><title>Dispositivo não encontrado</title></head><body style="font-family:sans-serif;padding:2rem;color:#374151"><h1>Dispositivo não encontrado</h1><p>O código escaneado não corresponde a nenhum aparelho cadastrado no IANE.</p></body></html>');
    return;
  }

  let device: any = null;

  if (pool && isDbConnected) {
    const result = await pool.query(`
      SELECT d.id, d.tag as "assetTag", d.brand, d.model, d.imei_1 as "imei1",
             d.status, d.condition,
             c.department as "department",
             c.name as "currentCollaboratorName",
             l.phone_number as "associatedPhoneNumber"
      FROM devices d
      LEFT JOIN collaborators c ON d.current_collaborator_id = c.id
      LEFT JOIN phone_lines l ON d.current_line_id = l.id
      WHERE d.id = $1 OR d.tag = $1
    `, [id]);
    if (result.rows.length > 0) device = result.rows[0];
  }

  if (!device) {
    res.status(404).send('<!DOCTYPE html><html lang="pt-BR"><head><meta charset="UTF-8"><title>Dispositivo não encontrado</title></head><body style="font-family:sans-serif;padding:2rem;color:#374151"><h1>Dispositivo não encontrado</h1><p>O código escaneado não corresponde a nenhum aparelho cadastrado no IANE.</p></body></html>');
    return;
  }

  const esc = (s: any) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] || c));
  const statusLabel = esc(device.status || 'Não informado');
  const conditionLabel = esc(device.condition || 'Não informado');
  const collabLabel = esc(device.currentCollaboratorName || 'Estoque do Gestor de Telefonia');
  const phoneLabel = esc(device.associatedPhoneNumber || 'Sem linha');
  const deptLabel = esc(device.department || 'Não informado');

  // Badges seguem o mesmo design system do StatusBadge (frontend)
  const badgeMap: Record<string, string> = {
    'Disponível': 'bg-emerald-50 text-emerald-800 border-emerald-200',
    'Em uso': 'bg-iane-50 text-iane-800 border-iane-200',
    'Em Uso': 'bg-iane-50 text-iane-800 border-iane-200',
    'Ativa': 'bg-iane-50 text-iane-800 border-iane-200',
    'Aguardando avaliação': 'bg-sun-50 text-gold-700 border-sun-300',
    'Em manutenção': 'bg-orange-50 text-orange-800 border-orange-200',
    'Reservado': 'bg-purple-50 text-purple-800 border-purple-200',
    'Aguardando baixa patrimonial': 'bg-rose-50 text-rose-800 border-rose-300',
    'Extraviado': 'bg-rose-100 text-rose-900 border-rose-200',
    'Baixado': 'bg-ink-100 text-ink-600 border-ink-300',
    'Cancelada': 'bg-rose-100 text-rose-900 border-rose-200',
    'Suspensa': 'bg-orange-50 text-orange-800 border-orange-200',
  };
  const statusBadgeClass = badgeMap[device.status || ''] || 'bg-ink-100 text-ink-700 border-ink-200';
  const conditionBadgeClass = badgeMap[device.condition || ''] || 'bg-ink-100 text-ink-700 border-ink-200';

  const html = `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Relatório do Aparelho · ${esc(device.assetTag)} · IANE</title>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;800&family=Source+Code+Pro:wght@400;600&display=swap" rel="stylesheet">
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background: #f3f4f6; color: #111827; padding: 24px; }
  .card { max-width: 720px; margin: 0 auto; background: #ffffff; border: 1px solid #e5e7eb; border-radius: 12px; padding: 32px; box-shadow: 0 1px 3px rgba(0,0,0,0.1); }
  .header { display: flex; align-items: center; gap: 16px; margin-bottom: 28px; padding-bottom: 20px; border-bottom: 2px solid #e5e7eb; }
  .logo { display: flex; align-items: center; gap: 10px; flex-shrink: 0; }
  .logo-img { width: 56px; height: 56px; object-fit: contain; display: block; }
  .brand { font-size: 18px; font-weight: 800; color: #111827; letter-spacing: 0.4px; }
  .tag { font-size: 20px; font-weight: 800; letter-spacing: 0.5px; color: #1f2937; font-family: 'Source Code Pro', ui-monospace, SFMono-Regular, Menlo, monospace; }
  .badge { display: inline-flex; align-items: center; gap: 6px; font-size: 10px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.6px; padding: 3px 10px; border-radius: 6px; white-space: nowrap; }
  .badge-dot { width: 8px; height: 8px; border-radius: 50%; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 16px; margin-bottom: 24px; }
  .field { background: #f9fafb; border: 1px solid #e5e7eb; border-radius: 8px; padding: 14px 16px; }
  .field-label { font-size: 10px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.6px; color: #6b7280; margin-bottom: 6px; display: block; }
  .field-value { font-size: 15px; font-weight: 600; color: #111827; word-break: break-all; }
  .field-value.mono { font-family: 'Source Code Pro', ui-monospace, SFMono-Regular, Menlo, monospace; }
  .footer { margin-top: 32px; font-size: 11px; color: #9ca3af; border-top: 1px solid #e5e7eb; padding-top: 16px; text-align: center; }
  @media print {
    body { background: #fff; padding: 0; }
    .card { box-shadow: none; border: none; }
  }
</style>
</head>
<body>
<div class="card">
  <div class="header">
    <div class="logo">
      <img class="logo-img" src="/logo.png" alt="Marca">
    </div>
    <div style="flex:1; display:flex; flex-direction:column; gap:8px;">
      <span class="tag">${esc(device.assetTag)}</span>
      <span class="badge ${statusBadgeClass}"><span class="badge-dot" style="background:currentColor"></span>${statusLabel}</span>
    </div>
  </div>

  <div class="grid">
    <div class="field"><span class="field-label">Marca</span><span class="field-value">${esc(device.brand)}</span></div>
    <div class="field"><span class="field-label">Modelo</span><span class="field-value">${esc(device.model)}</span></div>
    <div class="field"><span class="field-label">IMEI</span><span class="field-value mono">${esc(device.imei1 || '—')}</span></div>
    <div class="field"><span class="field-label">Estado de Conservação</span><span class="badge ${conditionBadgeClass}"><span class="badge-dot" style="background:currentColor"></span>${conditionLabel}</span></div>
    <div class="field"><span class="field-label">Departamento</span><span class="field-value">${deptLabel}</span></div>
    <div class="field"><span class="field-label">Linha Telefônica</span><span class="field-value mono">${phoneLabel}</span></div>
    <div class="field"><span class="field-label">Responsável</span><span class="field-value">${collabLabel}</span></div>
  </div>

  <div class="footer">Relatório gerado em ${new Date().toLocaleString('pt-BR')}</div>
</div>
</body>
</html>`;

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(html);
});

// 5. Linhas Telefônicas
app.get('/api/lines', requireReadAccess, route(async (_req, res) => {
  if (pool && isDbConnected) {
    const result = await pool.query(`
      SELECT
        l.id, l.phone_number as "phoneNumber", l.operator as "carrier", l.account_number as "accountNumber",
        l.plan_name as "planName", l.monthly_cost as "monthlyCost", l.status,
        l.current_device_id as "associatedDeviceId",
        d.tag as "associatedDeviceTag",
        d.model as "associatedDeviceModel",
        l.current_collaborator_id as "currentCollaboratorId",
        c.name as "currentCollaboratorName",
        l.notes, l.updated_at as "updatedAt",
        l.data
      FROM phone_lines l
      LEFT JOIN devices d ON l.current_device_id = d.id
      LEFT JOIN collaborators c ON l.current_collaborator_id = c.id
      ORDER BY l.phone_number ASC
    `);
    return res.json({ success: true, data: result.rows.map(mergeRow) });
  }
  res.json({ success: true, data: memoryStore.lines });
}));

app.post('/api/lines', jsonBodyValidator('lines'), requirePermission('linhas_edit'), route(async (req, res) => {
  const l = withId(req.body, 'line');

  if (pool && isDbConnected) {
    await upsertLine(pool, l);
    return res.status(201).json({ success: true, data: l });
  }

  // Fallback (somente com ALLOW_MEMORY_FALLBACK=true)
  const existingIdx = memoryStore.lines.findIndex(x => x.id === l.id);
  if (existingIdx >= 0) {
    memoryStore.lines[existingIdx] = { ...memoryStore.lines[existingIdx], ...l };
  } else {
    memoryStore.lines.push(l);
  }
  res.status(201).json({ success: true, data: l });
}));

app.delete('/api/lines/:id', requirePermission('linhas_edit'), async (req, res) => {
  const { id } = req.params;
  if (pool && isDbConnected) {
    try {
      await pool.query('DELETE FROM phone_lines WHERE id = $1', [id]);
      return res.json({ success: true, message: 'Linha excluída.' });
    } catch (err: any) {
      throw err;
    }
  }
  memoryStore.lines = memoryStore.lines.filter(l => l.id !== id);
  res.json({ success: true, message: 'Linha excluída.' });
});

// 6. Colaboradores
app.get('/api/collaborators', requireReadAccess, route(async (_req, res) => {
  if (pool && isDbConnected) {
    const result = await pool.query(`
      SELECT
        id, name as "fullName", registration_id as "registrationNumber",
        department, sector, unit, role as "position", email as "corporateEmail",
        phone as "contactPhone", active, created_at as "createdAt", data
      FROM collaborators
      ORDER BY name ASC
    `);
    const rows = result.rows.map(mergeRow).map((c: any) => ({
      ...c,
      status: c.status || (c.active === false ? 'Desligado' : 'Ativo'),
    }));
    return res.json({ success: true, data: rows });
  }
  res.json({ success: true, data: memoryStore.collaborators });
}));

app.post('/api/collaborators', jsonBodyValidator('collaborators'), requirePermission('colaboradores_edit'), route(async (req, res) => {
  const c = withId(req.body, 'col');

  if (pool && isDbConnected) {
    await upsertCollaborator(pool, c);
    return res.status(201).json({ success: true, data: c });
  }

  // Fallback (somente com ALLOW_MEMORY_FALLBACK=true)
  const existingIdx = memoryStore.collaborators.findIndex(x => x.id === c.id);
  if (existingIdx >= 0) {
    memoryStore.collaborators[existingIdx] = { ...memoryStore.collaborators[existingIdx], ...c };
  } else {
    memoryStore.collaborators.push(c);
  }
  res.status(201).json({ success: true, data: c });
}));

app.delete('/api/collaborators/:id', requirePermission('colaboradores_edit'), async (req, res) => {
  const { id } = req.params;
  if (pool && isDbConnected) {
    try {
      await pool.query('DELETE FROM collaborators WHERE id = $1', [id]);
      return res.json({ success: true, message: 'Colaborador excluído.' });
    } catch (err: any) {
      throw err;
    }
  }
  memoryStore.collaborators = memoryStore.collaborators.filter(c => c.id !== id);
  res.json({ success: true, message: 'Colaborador excluído.' });
});

// Novas solicitações usam o fluxo de Chamados. O histórico legado permanece consultável.
const integratedTypes = ['Devolução', 'Substituição', 'Transferência', 'Entrega'] as const;
const terminalRequestStatuses = ['Concluída', 'Recusada', 'Cancelada'];
const requestColumns = `id, request_type as type, created_by_id as "requesterId",
  requester_name as "requesterName", created_at as "createdAt", status, data,
  decided_by_id as "decidedById", decided_by_name as "decidedByName", decided_at as "decidedAt",
  rejection_reason as "rejectionReason", movement_ids as "movementIds"`;

const availableDeliveryLine = `status = $1
  AND NULLIF(current_collaborator_id, '') IS NULL AND NULLIF(current_device_id, '') IS NULL`;

function deliveryLineStatus(catalogs: CatalogRecord): string {
  return catalogs.lineStatuses.find((item) => item.id === 'line-status-available')?.name || 'Disponível';
}

async function prepareDeliveryRequest(client: pg.PoolClient, input: Record<string, any>) {
  const errors = validateDeliveryFields(input);
  const error = Object.values(errors)[0];
  if (error) throw new HttpError(400, error);
  const cpf = parseDeliveryCpf(input.cpf)!;
  const cpfPattern = new RegExp([...cpf].join('[\\s.-]*'), 'g');
  const redact = (value: string) => value.trim().replace(cpfPattern, '[CPF omitido]');
  const catalogs = await getCatalogsFromDb(client);
  const departmentName = input.department.trim();
  if (!catalogs.departments.some((item) => item.name === departmentName)) {
    throw new HttpError(400, 'Selecione um departamento cadastrado.');
  }
  const data: Record<string, unknown> = {
    employeeName: redact(input.employeeName), cpf, position: redact(input.position),
    department: redact(departmentName), deliveryDate: input.deliveryDate,
    isNewLine: input.isNewLine, notes: redact(input.notes || ''),
  };
  const description = [
    'Solicitação: Entrega', 'Funcionário: ' + data.employeeName, 'Cargo: ' + data.position,
    'Departamento: ' + data.department, 'Data desejada: ' + data.deliveryDate,
    'Linha nova: ' + data.isNewLine,
  ];
  if (input.isNewLine === 'Não') {
    const [line] = (await client.query(
      `SELECT id, phone_number, operator FROM phone_lines WHERE ${availableDeliveryLine} AND id = $2 FOR SHARE`,
      [deliveryLineStatus(catalogs), input.lineId],
    )).rows;
    if (!line) throw new HttpError(400, 'Selecione uma linha disponível.');
    Object.assign(data, { lineId: line.id, lineNumber: redact(line.phone_number), lineCarrier: redact(line.operator || '') });
    description.push('Linha disponível: ' + data.lineNumber + ' · ' + data.lineCarrier);
  }
  if (data.notes) description.push('Observações: ' + data.notes);
  return { data, description };
}

type StoredRequestIntegration = RequestIntegration & Omit<TicketOpening, 'requesterEmail'> & {
  lastAttempt?: string;
  retryAt?: number;
};

type MovementRequestRow = Omit<RequestRecord, 'createdAt' | 'data'> & {
  createdAt: Date;
  data: Record<string, unknown> & { integration?: StoredRequestIntegration };
};

function auditRequest(q: Queryable, action: string, id: string, user: string, details: string) {
  return insertAudit(q, {
    id: randomBytes(16).toString('hex'),
    action, entityType: 'Solicitação', entityId: id, entityLabel: id, user, details,
  });
}

function validRequesterEmail(value: unknown): string | undefined {
  const email = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return email;
}

async function synchronizeIntegratedRequest(
  db: pg.Pool, row: MovementRequestRow, requestedBy: string, minimumInterval = 25_000,
): Promise<MovementRequestRow> {
  const integration = row.data.integration;
  const now = Date.now();
  if (!integration?.managed || (integration.retryAt || 0) > now ||
    now - Date.parse(integration.lastAttempt || '') < minimumInterval) return row;

  const attempted = new Date(now).toISOString();
  // Um único processo pode iniciar a tentativa para o estado observado da linha.
  const claim = await db.query(
    `UPDATE movement_requests SET data = jsonb_set(data, '{integration,lastAttempt}', to_jsonb($2::text))
     WHERE id = $1 AND (data->'integration'->>'lastAttempt') IS NOT DISTINCT FROM $3`,
    [row.id, attempted, integration.lastAttempt ?? null],
  );
  if (claim.rowCount !== 1) return row;

  const next = { ...integration, lastAttempt: attempted };
  let status = row.status;
  let rejectionReason = row.rejectionReason;
  let auditDetails: string | undefined;
  try {
    let opening: TicketOpening | undefined;
    if (!integration.ticketId) {
      const requester = await db.query<{ email: string | null }>('SELECT email FROM system_users WHERE id = $1', [row.requesterId]);
      const requesterEmail = validRequesterEmail(requester.rows[0]?.email);
      if (!requesterEmail) throw new TicketSyncError('Cadastre um e-mail válido para o solicitante na Gestão de Equipamentos.');
      opening = { requesterEmail, type: integration.type, description: integration.description };
    }
    const progress = await requestTicketProgress(row.id, opening);
    if (integration.ticketId && (progress.ticketId !== integration.ticketId || progress.publicId !== integration.publicId)) {
      throw new TicketSyncError('O chamado retornado é diferente do chamado vinculado.');
    }
    const history = [...(integration.history || [])];
    if (progress.status !== row.status || progress.checklist.completed !== integration.checklist?.completed ||
      progress.checklist.total !== integration.checklist?.total) {
      history.push({ status: progress.status, updatedAt: progress.updatedAt, checklist: progress.checklist });
    }
    Object.assign(next, progress, {
      history,
      syncError: null,
      retryAt: undefined,
      completionObservedAt: progress.status === 'Concluída' ? integration.completionObservedAt || attempted : undefined,
    });
    status = progress.status;
    rejectionReason = progress.rejectionReason ?? undefined;
    if (!integration.ticketId || status !== row.status || integration.syncError) {
      auditDetails = `Chamado #${progress.ticketId} · ${status}`;
    }
  } catch (error) {
    next.syncError = error instanceof TicketSyncError ? error.message : 'Falha de sincronização.';
    if (error instanceof TicketSyncError && error.retryAfterSeconds > 0) {
      next.retryAt = now + error.retryAfterSeconds * 1000;
    }
    if (next.syncError !== integration.syncError) auditDetails = next.syncError;
  }

  const data = { ...row.data, integration: next };
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const updated = await client.query<MovementRequestRow>(
      `UPDATE movement_requests SET status = $2, data = $3::jsonb, rejection_reason = $4
       WHERE id = $1 AND data->'integration'->>'lastAttempt' = $5 RETURNING ${requestColumns}`,
      [row.id, status, JSON.stringify(data), rejectionReason ?? null, attempted],
    );
    if (auditDetails && updated.rowCount) await auditRequest(client, 'SINCRONIZAR', row.id, requestedBy, auditDetails);
    await client.query('COMMIT');
    return updated.rows[0] ?? row;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function prepareCustodyRequest(client: pg.PoolClient, type: string, input: Record<string, any>) {
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  const notes = typeof input.notes === 'string' ? input.notes.trim() : '';
  if (reason.length < 5 || reason.length > 1500 || notes.length > 1500 ||
    (input.notes != null && typeof input.notes !== 'string') || reason.includes('\0') || notes.includes('\0')) {
    throw new HttpError(400, 'Informe o motivo (5 a 1500 caracteres) e observações de até 1500 caracteres.');
  }
  const { collaboratorId, deviceId, destinationCollaboratorId } = input;
  if (typeof collaboratorId !== 'string' || !collaboratorId || typeof deviceId !== 'string' || !deviceId) {
    throw new HttpError(400, 'Selecione o colaborador responsável e o equipamento.');
  }

  const [owner] = (await client.query('SELECT id, name, department FROM collaborators WHERE id = $1 FOR SHARE', [collaboratorId])).rows;
  const [device] = (await client.query(
    'SELECT id, tag, brand, model, imei_1 FROM devices WHERE id = $1 AND current_collaborator_id = $2 FOR SHARE',
    [deviceId, collaboratorId],
  )).rows;
  if (!owner || !device) throw new HttpError(400, 'Selecione um aparelho vinculado ao colaborador.');

  const equipmentName = [device.brand, device.model].filter(Boolean).join(' ');
  const data: MovementRequestRow['data'] = {
    collaboratorId: owner.id, collaboratorName: owner.name, department: owner.department,
    deviceId: device.id, deviceTag: device.tag, deviceName: equipmentName, imei: device.imei_1, reason, notes,
  };
  const description = [
    'Solicitação: ' + type, 'Colaborador: ' + owner.name,
    'Equipamento: ' + [device.tag || device.imei_1 || device.id, equipmentName].filter(Boolean).join(' · '),
    'Motivo: ' + reason,
  ];
  if (type === 'Transferência') {
    if (typeof destinationCollaboratorId !== 'string' || !destinationCollaboratorId || destinationCollaboratorId === owner.id) {
      throw new HttpError(400, 'Selecione um destinatário diferente.');
    }
    const [destination] = (await client.query('SELECT id, name FROM collaborators WHERE id = $1 AND active IS TRUE FOR SHARE', [destinationCollaboratorId])).rows;
    if (!destination) throw new HttpError(400, 'Selecione um colaborador de destino ativo.');
    Object.assign(data, { destinationCollaboratorId: destination.id, destinationCollaboratorName: destination.name });
    description.push('Novo responsável: ' + destination.name);
  }
  if (notes) description.push('Observações: ' + notes);
  return { data, description };
}

async function createIntegratedRequest(req: Request, res: Response) {
  const user = (req as any).user;
  if (!pool || !isDbConnected) throw new HttpError(503, 'Banco de dados indisponível.');
  if (!integratedRequests) throw new HttpError(503, 'A abertura de solicitações está temporariamente desativada.');

  const type = integratedTypes.find((value) => value === req.body?.type);
  const key = req.body?.requestKey;
  if (!type || typeof key !== 'string' || !/^[a-f0-9]{32}$/.test(key)) {
    throw new HttpError(400, 'Tipo ou identificador de solicitação inválido.');
  }
  const id = 'request-' + key;
  const requesterName = user.fullName || user.username;
  const db = pool;
  const previous = await db.query<MovementRequestRow>(`SELECT ${requestColumns} FROM movement_requests WHERE id = $1`, [id]);
  if (previous.rows[0]) {
    const row = previous.rows[0];
    if (row.requesterId !== String(user.id) || !row.data.integration?.managed) throw new HttpError(409, 'Identificador já utilizado.');
    return res.json({ success: true, data: mapRequestRow(await synchronizeIntegratedRequest(db, row, requesterName)) });
  }

  if (!validRequesterEmail(user.email)) {
    throw new HttpError(400, 'Cadastre o e-mail do usuário correspondente ao sistema de chamados.');
  }
  const input = req.body?.data;
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new HttpError(400, 'Informe os dados da solicitação.');
  const client = await db.connect();
  let row: MovementRequestRow;
  let created: boolean;
  try {
    await client.query('BEGIN');
    const { data, description } = type === 'Entrega'
      ? await prepareDeliveryRequest(client, input)
      : await prepareCustodyRequest(client, type, input);
    const text = description.join('\n');
    if (text.length > 5000) throw new HttpError(400, 'Reduza o texto do motivo ou das observações.');
    data.integration = {
      managed: true, type, description: text,
      history: [{ status: 'Aguardando integração', updatedAt: new Date().toISOString() }],
    };
    const result = await client.query<MovementRequestRow>(
      `INSERT INTO movement_requests (id, request_type, created_by_id, requester_name, data, status, movement_ids)
       VALUES ($1, $2, $3, $4, $5::jsonb, 'Aguardando integração', ARRAY[]::text[])
       ON CONFLICT(id) DO NOTHING RETURNING ${requestColumns}`,
      [id, type, user.id, requesterName, JSON.stringify(data)],
    );
    created = result.rowCount === 1;
    row = result.rows[0] ?? (await client.query<MovementRequestRow>(
      `SELECT ${requestColumns} FROM movement_requests WHERE id = $1 AND created_by_id = $2`, [id, user.id],
    )).rows[0];
    if (!row?.data.integration?.managed) throw new HttpError(409, 'Identificador já utilizado.');
    if (created) await auditRequest(client, 'CRIAR', id, requesterName, type);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  return res.status(created ? 201 : 200).json({
    success: true, data: mapRequestRow(await synchronizeIntegratedRequest(db, row, requesterName)),
  });
}

app.get('/api/requests/options', requireRequestCreator, route(async (req, res) => {
  if (!integratedRequests) throw new HttpError(503, 'A abertura de solicitações está temporariamente desativada.');
  if (!pool || !isDbConnected) throw new HttpError(503, 'Banco de dados indisponível.');
  if (req.query.type === 'Entrega') {
    const catalogs = await getCatalogsFromDb(pool);
    const { rows: lines } = await pool.query(
      `SELECT id, phone_number AS "phoneNumber", operator AS carrier
       FROM phone_lines WHERE ${availableDeliveryLine} ORDER BY phone_number`,
      [deliveryLineStatus(catalogs)],
    );
    return res.json({ success: true, data: { departments: catalogs.departments, lines } });
  }
  const [collaborators, devices] = await Promise.all([
    pool.query('SELECT id, name as "fullName", department, active FROM collaborators ORDER BY name'),
    pool.query(`SELECT id, tag as "assetTag", brand, model, imei_1 as imei,
      current_collaborator_id as "currentCollaboratorId" FROM devices WHERE current_collaborator_id IS NOT NULL ORDER BY tag`),
  ]);
  return res.json({ success: true, data: { collaborators: collaborators.rows, devices: devices.rows } });
}));

async function listRequests(req: Request, res: Response, refresh = false) {
  const user = (req as any).user;
  const seeAll = canViewAllRequests(user.role);
  if (!pool || !isDbConnected) {
    const rows = seeAll ? memoryStore.requests : memoryStore.requests.filter((request) => request.requesterId === user.id);
    return res.json({ success: true, data: rows.map(mapRequestRow) });
  }

  const db = pool;
  const { rows } = await db.query<MovementRequestRow>(
    `SELECT ${requestColumns} FROM movement_requests ${seeAll ? '' : 'WHERE created_by_id = $1'}
     ORDER BY created_at DESC`, seeAll ? [] : [user.id],
  );
  if (!refresh || !integratedRequests) return res.json({ success: true, data: rows.map(mapRequestRow) });

  const now = Date.now();
  const selected = typeof req.body?.requestId === 'string' ? req.body.requestId : undefined;
  const candidates = rows
    .filter(({ id, status, data: { integration } }) => {
      if (!integration?.managed || (integration.retryAt || 0) > now) return false;
      const elapsed = now - (Date.parse(integration.lastAttempt || '') || 0);
      const interval = id === selected ? 10_000 : terminalRequestStatuses.includes(status) ? 300_000 : 25_000;
      return elapsed >= interval;
    })
    .sort((a, b) => (Date.parse(a.data.integration?.lastAttempt || '') || 0) -
      (Date.parse(b.data.integration?.lastAttempt || '') || 0))
    .slice(0, 6);
  const prioritized = selected ? rows.find((row) => row.id === selected) : undefined;
  if (prioritized?.data.integration?.managed && !candidates.includes(prioritized)) {
    candidates.unshift(prioritized);
  }
  const requester = user.fullName || user.username;
  const refreshed = await Promise.all(candidates.map((row) => synchronizeIntegratedRequest(
    db, row, requester, row.id === selected ? 10_000 : 25_000,
  )));
  const byId = new Map(refreshed.map((row) => [row.id, row]));
  return res.json({ success: true, data: rows.map((row) => mapRequestRow(byId.get(row.id) || row)) });
}

app.get('/api/requests', requireRequestsAccess, route(listRequests));
app.post('/api/requests/sync', requireRequestsAccess, route((req, res) => listRequests(req, res, true)));
app.post('/api/requests', requireRequestCreator, route(createIntegratedRequest));
function requireLegacyPendingRequest(row: { type: string; status?: string; data?: { integration?: unknown } } | undefined) {
  if (!row) throw new HttpError(404, 'Solicitação não encontrada.');
  if (!isLegacyRequest(row)) throw new HttpError(403, 'As decisões são realizadas no sistema de chamados.');
  if ((row.status || 'Pendente de aprovação') !== 'Pendente de aprovação') {
    throw new HttpError(409, 'Esta solicitação já foi decidida e não pode ser alterada novamente.');
  }
}

async function lockLegacyRequest(client: pg.PoolClient, id: string) {
  const { rows: [row] } = await client.query<MovementRequestRow>(
    `SELECT ${requestColumns} FROM movement_requests WHERE id = $1 FOR UPDATE`, [id],
  );
  requireLegacyPendingRequest(row);
  return row;
}

function deliveryDestination(movements: any[], devices: any[], lines: any[]): string {
  const [movement] = movements;
  const [device] = devices;
  const destination = movement?.destinationCollaboratorId;
  const [line] = lines;
  if (movements.length !== 1 || movement?.type !== 'Entrega' ||
      typeof destination !== 'string' || !destination.trim() ||
      devices.length !== 1 || typeof movement.deviceId !== 'string' || !movement.deviceId ||
      device?.id !== movement.deviceId ||
      device?.currentCollaboratorId !== destination ||
      (movement.phoneLineId
        ? lines.length !== 1 || line?.id !== movement.phoneLineId ||
          line?.associatedDeviceId !== device.id || line?.currentCollaboratorId !== destination ||
          device.associatedLineId !== line.id
        : lines.length !== 0)) {
    throw new HttpError(400, 'Informe um único destino para a movimentação, o aparelho e a linha da Entrega.');
  }
  return destination;
}

function requireMatchingDeliveryCpf(requested: unknown, registered: unknown): void {
  const cpf = readStoredDeliveryCpf(requested);
  if (!cpf || cpf !== readStoredDeliveryCpf(registered)) {
    throw new HttpError(400, 'Selecione o colaborador cadastrado com o mesmo CPF informado na solicitação.');
  }
}

app.post('/api/requests/:id/reject', requireLegacyRequestApprover, route(async (req, res) => {
  const user = (req as any).user;
  const requestId = String(req.params.id || '');
  const reason = (str(req.body?.reason) || '').trim();

  if (pool && isDbConnected) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await lockLegacyRequest(client, requestId);
      const updated = await client.query(
        `UPDATE movement_requests
         SET status = 'Recusada', decided_by_id = $2, decided_by_name = $3,
             decided_at = CURRENT_TIMESTAMP, rejection_reason = NULLIF($4, '')
         WHERE id = $1 AND status = 'Pendente de aprovação'
         RETURNING ${requestColumns}`,
        [requestId, String(user.id), str(user.fullName) || str(user.username), reason]
      );
      if (!updated.rows[0]) throw new HttpError(409, 'Esta solicitação já foi decidida e não pode ser alterada novamente.');
      await client.query('COMMIT');
      return res.json({ success: true, data: mapRequestRow(updated.rows[0]) });
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch { /* já encerrada */ }
      throw error;
    } finally {
      client.release();
    }
  }

  const requestIndex = memoryStore.requests.findIndex((item: any) => item.id === requestId);
  if (requestIndex < 0) throw new HttpError(404, 'Solicitação não encontrada.');
  const request = memoryStore.requests[requestIndex];
  requireLegacyPendingRequest(request);
  const decidedRequest = {
    ...request,
    status: 'Recusada',
    decidedById: String(user.id),
    decidedByName: str(user.fullName) || str(user.username),
    decidedAt: new Date().toISOString(),
    rejectionReason: reason || undefined,
  };
  memoryStore.requests[requestIndex] = decidedRequest;
  return res.json({ success: true, data: mapRequestRow(decidedRequest) });
}));

app.post('/api/requests/:id/approve', requireLegacyRequestApprover, route(async (req, res) => {
  const user = (req as any).user;
  const requestId = String(req.params.id || '');
  const devices = Array.isArray(req.body?.devices) ? req.body.devices : [];
  const lines = Array.isArray(req.body?.lines) ? req.body.lines : [];
  const movements = Array.isArray(req.body?.movements) ? req.body.movements : [];
  const auditLogs = Array.isArray(req.body?.auditLogs) ? req.body.auditLogs : [];
  const expected = req.body?.expected || {};

  if (pool && isDbConnected) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const current = await lockLegacyRequest(client, requestId);
      if (movements.length === 0) throw new HttpError(400, 'A aprovação precisa registrar ao menos uma movimentação.');
      if (current.type !== req.body?.type) throw new HttpError(400, 'O fluxo enviado não corresponde ao tipo da solicitação.');

      if (current.type === 'Entrega') {
        const destination = deliveryDestination(movements, devices, lines);
        const { rows: [collaborator] } = await client.query(
          "SELECT data->>'cpf' AS cpf FROM collaborators WHERE id = $1 AND active IS TRUE FOR SHARE",
          [destination],
        );
        requireMatchingDeliveryCpf(current.data.cpf, collaborator?.cpf);
      }

      for (const expectedDevice of Array.isArray(expected.devices) ? expected.devices : []) {
        const fresh = await client.query(
          `SELECT status, current_collaborator_id as "currentCollaboratorId",
                  current_line_id as "associatedLineId" FROM devices WHERE id = $1 FOR UPDATE`,
          [expectedDevice.id]
        );
        const row = fresh.rows[0];
        if (!row || row.status !== expectedDevice.status ||
            String(row.currentCollaboratorId || '') !== String(expectedDevice.currentCollaboratorId || '') ||
            String(row.associatedLineId || '') !== String(expectedDevice.associatedLineId || '')) {
          throw new HttpError(409, 'Os dados do aparelho mudaram após a abertura do modal. Atualize a tela e tente novamente.');
        }
      }
      for (const expectedLine of Array.isArray(expected.lines) ? expected.lines : []) {
        const fresh = await client.query(
          `SELECT status, current_collaborator_id as "currentCollaboratorId",
                  current_device_id as "associatedDeviceId" FROM phone_lines WHERE id = $1 FOR UPDATE`,
          [expectedLine.id]
        );
        const row = fresh.rows[0];
        if (!row || row.status !== expectedLine.status ||
            String(row.currentCollaboratorId || '') !== String(expectedLine.currentCollaboratorId || '') ||
            String(row.associatedDeviceId || '') !== String(expectedLine.associatedDeviceId || '')) {
          throw new HttpError(409, 'Os dados da linha mudaram após a abertura do modal. Atualize a tela e tente novamente.');
        }
      }

      const movementIds = movements.map((movement: any) => String(movement.id));
      const approvedAt = new Date().toISOString();
      const approverName = str(user.fullName) || str(user.username);
      const requestApproval = {
        requestId,
        requestType: current.type,
        requesterName: current.requesterName,
        requestedAt: current.createdAt instanceof Date
          ? current.createdAt.toISOString()
          : String(current.createdAt),
        approverName,
        approvedAt,
        primaryMovementId: movementIds[0],
      };
      const approvedMovements = movements.map((movement: any) => ({ ...movement, requestApproval }));

      for (const device of devices) await upsertDevice(client, device);
      for (const line of lines) await upsertLine(client, line);
      for (const movement of approvedMovements) await upsertMovement(client, movement);
      for (const audit of auditLogs) await insertAudit(client, { ...audit, user: str(user.fullName) || str(user.username) });

      const updated = await client.query(
        `UPDATE movement_requests
         SET status = 'Aprovada', decided_by_id = $2, decided_by_name = $3,
             decided_at = $5::TIMESTAMP WITH TIME ZONE, movement_ids = $4::TEXT[]
         WHERE id = $1 AND status = 'Pendente de aprovação'
         RETURNING ${requestColumns}`,
         [requestId, String(user.id), approverName, movementIds, approvedAt]
      );
      if (!updated.rows[0]) throw new HttpError(409, 'Esta solicitação já foi decidida e não pode ser aprovada novamente.');
      await client.query('COMMIT');
      return res.json({ success: true, data: {
        request: mapRequestRow(updated.rows[0]), devices, lines, movements: approvedMovements,
      } });
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch { /* já encerrada */ }
      throw error;
    } finally {
      client.release();
    }
  }

  const request = memoryStore.requests.find((item: any) => item.id === requestId);
  if (!request) throw new HttpError(404, 'Solicitação não encontrada.');
  requireLegacyPendingRequest(request);
  if (movements.length === 0) throw new HttpError(400, 'A aprovação precisa registrar ao menos uma movimentação.');
  if (request.type !== req.body?.type) throw new HttpError(400, 'O fluxo enviado não corresponde ao tipo da solicitação.');
  if (request.type === 'Entrega') {
    const destination = deliveryDestination(movements, devices, lines);
    const collaborator = memoryStore.collaborators.find((item: any) =>
      item.id === destination && item.active !== false && item.status !== 'Desligado');
    requireMatchingDeliveryCpf(request.data?.cpf, collaborator?.cpf);
  }
  for (const expectedDevice of Array.isArray(expected.devices) ? expected.devices : []) {
    const row = memoryStore.devices.find((item: any) => item.id === expectedDevice.id);
    if (!row || row.status !== expectedDevice.status ||
        String(row.currentCollaboratorId || '') !== String(expectedDevice.currentCollaboratorId || '') ||
        String(row.associatedLineId || '') !== String(expectedDevice.associatedLineId || '')) {
      throw new HttpError(409, 'Os dados do aparelho mudaram após a abertura do modal. Atualize a tela e tente novamente.');
    }
  }
  for (const expectedLine of Array.isArray(expected.lines) ? expected.lines : []) {
    const row = memoryStore.lines.find((item: any) => item.id === expectedLine.id);
    if (!row || row.status !== expectedLine.status ||
        String(row.currentCollaboratorId || '') !== String(expectedLine.currentCollaboratorId || '') ||
        String(row.associatedDeviceId || '') !== String(expectedLine.associatedDeviceId || '')) {
      throw new HttpError(409, 'Os dados da linha mudaram após a abertura do modal. Atualize a tela e tente novamente.');
    }
  }
  const replaceById = (target: any[], incoming: any[]) => {
    for (const item of incoming) {
      const index = target.findIndex((existing) => existing.id === item.id);
      if (index < 0) target.unshift(item);
      else target[index] = { ...target[index], ...item };
    }
  };
  const approvedAt = new Date().toISOString();
  const approverName = str(user.fullName) || str(user.username);
  const movementIds = movements.map((movement: any) => String(movement.id));
  const requestApproval = {
    requestId,
    requestType: request.type,
    requesterName: request.requesterName,
    requestedAt: request.createdAt,
    approverName,
    approvedAt,
    primaryMovementId: movementIds[0],
  };
  const approvedMovements = movements.map((movement: any) => ({ ...movement, requestApproval }));

  replaceById(memoryStore.devices, devices);
  replaceById(memoryStore.lines, lines);
  replaceById(memoryStore.movements, approvedMovements);
  replaceById(memoryStore.auditLogs, auditLogs.map((audit: any) => ({ ...audit, user: str(user.fullName) || str(user.username) })));
  const decidedRequest = {
    ...request,
    status: 'Aprovada',
    decidedById: String(user.id),
    decidedByName: approverName,
    decidedAt: approvedAt,
    movementIds,
  };
  const index = memoryStore.requests.findIndex((item: any) => item.id === requestId);
  memoryStore.requests[index] = decidedRequest;
  return res.json({ success: true, data: { request: mapRequestRow(decidedRequest), devices, lines, movements: approvedMovements } });
}));

// 7. Movimentações Patrimoniais
app.get('/api/movements', requireReadAccess, route(async (_req, res) => {
  if (pool && isDbConnected) {
    const result = await pool.query(`
      SELECT
        id, batch_operation_id as "batchOperationId", flow_type as "flowType",
        device_id as "deviceId", device_tag as "deviceTag", device_model as "deviceName",
        device_imei as "imei", origin_collaborator_id as "originCollaboratorId",
        origin_collaborator_name as "originCollaboratorName",
        destination_collaborator_id as "destinationCollaboratorId",
        destination_collaborator_name as "destinationCollaboratorName",
        movement_type as "type", movement_date as "date",
        operator_name as "registeredBy", condition_at_movement as "conditionAtMovement",
        accessories_returned as "accessoriesIncluded", reason,
        document_term_id as "documentId",
        created_at as "createdAt", data
      FROM movements
      ORDER BY created_at DESC
    `);
    return res.json({ success: true, data: result.rows.map(mergeRow) });
  }
  res.json({ success: true, data: memoryStore.movements });
}));

app.post('/api/movements', jsonBodyValidator('movements'), requirePermission('movimentacoes'), route(async (req, res) => {
  const m = withId(req.body, 'mov');

  if (pool && isDbConnected) {
    await upsertMovement(pool, m);
    return res.status(201).json({ success: true, data: m });
  }

  // Fallback (somente com ALLOW_MEMORY_FALLBACK=true)
  memoryStore.movements.unshift(m);
  res.status(201).json({ success: true, data: m });
}));

// 8. Transação Atômica Oficial: Transferência entre Colaboradores (2 Etapas)
app.post('/api/movements/transfer', requirePermission('movimentacoes'), async (req, res) => {
  if (!pool || !isDbConnected) {
    return res.json({ success: true, message: 'Transferência registrada localmente (Modo Fallback).' });
  }

  const {
    deviceId,
    originCollaboratorId,
    destinationCollaboratorId,
    movementDate,
    operatorName,
    conditionAtEvaluation,
    stockDestinationStatus,
    accessoriesReturned,
    reason,
  } = req.body;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const batchOperationId = `batch-transf-${Date.now()}`;
    const STOCK_LABEL = 'Estoque';
    const catalogs = await getCatalogsFromDb(client);
    const availableDeviceStatus = catalogs.deviceStatuses.find((item) => item.id === 'device-status-available')?.name || 'Disponível';
    const inUseDeviceStatus = catalogs.deviceStatuses.find((item) => item.id === 'device-status-in-use')?.name || 'Em uso';

    const devRes = await client.query('SELECT * FROM devices WHERE id = $1 FOR UPDATE', [deviceId]);
    if (devRes.rows.length === 0) throw new Error('Dispositivo não encontrado');
    const device = devRes.rows[0];

    const origColRes = await client.query('SELECT name FROM collaborators WHERE id = $1', [originCollaboratorId]);
    const originName = origColRes.rows[0]?.name || 'Colaborador Anterior';

    const destColRes = await client.query('SELECT name FROM collaborators WHERE id = $1', [destinationCollaboratorId]);
    const destName = destColRes.rows[0]?.name || 'Novo Colaborador';

    // ETAPA 1: Retorno ao Estoque com avaliação técnica
    const stage1Id = `mov-${Date.now()}-1`;
    await client.query(`
      INSERT INTO movements (
        id, batch_operation_id, flow_type, device_id, device_tag, device_model, device_imei,
        origin_collaborator_id, origin_collaborator_name, destination_collaborator_id, destination_collaborator_name,
        movement_type, movement_date, operator_name, condition_at_movement, accessories_returned,
        reason, stock_transit
      ) VALUES ($1, $2, 'transferencia', $3, $4, $5, $6, $7, $8, NULL, $9, 'Devolução', $10, $11, $12, $13, $14, true)
    `, [
      stage1Id, batchOperationId, device.id, device.tag, device.model, device.imei_1,
      originCollaboratorId, originName, STOCK_LABEL, movementDate, operatorName,
      conditionAtEvaluation, accessoriesReturned || [],
      `Etapa 1/2 [Transferência]: Retorno ao Estoque com avaliação técnica. Motivo: ${reason || 'Transferência de custódia'}`
    ]);

    // ETAPA 2: Apenas se 'Disponível'
    if (stockDestinationStatus === availableDeviceStatus) {
      const stage2Id = `mov-${Date.now()}-2`;
      await client.query(`
        INSERT INTO movements (
          id, batch_operation_id, flow_type, device_id, device_tag, device_model, device_imei,
          origin_collaborator_id, origin_collaborator_name, destination_collaborator_id, destination_collaborator_name,
          movement_type, movement_date, operator_name, condition_at_movement, reason, stock_transit
        ) VALUES ($1, $2, 'transferencia', $3, $4, $5, $6, NULL, $7, $8, $9, 'Entrega', $10, $11, $12, $13, false)
      `, [
        stage2Id, batchOperationId, device.id, device.tag, device.model, device.imei_1,
        STOCK_LABEL, destinationCollaboratorId, destName, movementDate, operatorName,
        conditionAtEvaluation,
        `Etapa 2/2 [Transferência]: Conclusão da entrega ao novo colaborador após conferência no estoque.`
      ]);

      await client.query(`
        UPDATE devices
        SET status = $4,
            current_collaborator_id = $1,
            condition = $2,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = $3
      `, [destinationCollaboratorId, conditionAtEvaluation, device.id, inUseDeviceStatus]);
    } else {
      await client.query(`
        UPDATE devices
        SET status = $1,
            current_collaborator_id = NULL,
            current_line_id = NULL,
            condition = $2,
            stock_custody_notes = $3,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = $4
      `, [
        stockDestinationStatus,
        conditionAtEvaluation,
        `Transferência interrompida na Etapa 1. Aparelho retido no Estoque (${stockDestinationStatus}) para avaliação/reparo antes de nova atribuição.`,
        device.id
      ]);
    }

    await client.query('COMMIT');
    res.json({
      success: true,
      batchOperationId,
      message: stockDestinationStatus === availableDeviceStatus
        ? 'Transferência atômica em 2 etapas concluída com sucesso no PostgreSQL!'
        : `Etapa 1 executada: Aparelho devolvido ao estoque com status '${stockDestinationStatus}'.`
    });
  } catch (err: any) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
});

// 9. Termos e Documentos Oficiais
app.get('/api/terms', requireReadAccess, route(async (_req, res) => {
  if (pool && isDbConnected) {
    const result = await pool.query(`
      SELECT
        id, term_number as "code", type, collaborator_id as "collaboratorId",
        collaborator_name as "collaboratorName", device_id as "deviceId",
        device_tag as "deviceTag", device_model as "deviceModel",
        phone_line_number as "phoneNumber", generation_date as "date",
        signed_status as "status", file_name as "fileName", notes, data,
        (file_data IS NOT NULL AND file_data <> '') as "hasFile"
      FROM terms_documents
      ORDER BY generation_date DESC, created_at DESC
    `);
    // Registros antigos (sem JSONB) não possuem cláusulas/acessórios: garante listas vazias para o visualizador de termos
    const rows = result.rows.map(mergeRow).map((t: any) => ({
      ...t,
      clauses: Array.isArray(t.clauses) ? t.clauses : [],
      accessoriesList: Array.isArray(t.accessoriesList) ? t.accessoriesList : [],
    }));
    return res.json({ success: true, data: rows });
  }
  const memoryRows = memoryStore.terms.map((t: any) => {
    const { fileData, ...rest } = t;
    return { ...rest, hasFile: !!fileData };
  });
  res.json({ success: true, data: memoryRows });
}));

/** Valida o PDF recebido em base64 (tipo real, tamanho) e devolve somente o conteúdo. */
function readPdfBase64(input: any): string | null {
  if (!input || typeof input !== 'string') return null;
  const base64 = input.includes(',') ? input.slice(input.indexOf(',') + 1) : input;
  let buffer: Buffer;
  try {
    buffer = Buffer.from(base64, 'base64');
  } catch {
    throw new HttpError(400, 'O arquivo PDF enviado é inválido.');
  }
  if (buffer.length === 0) throw new HttpError(400, 'O arquivo PDF enviado está vazio.');
  if (buffer.length > 15 * 1024 * 1024) {
    throw new HttpError(413, 'O PDF excede o limite de 15 MB. Reduza o arquivo antes de anexar.');
  }
  if (buffer.subarray(0, 5).toString('latin1') !== '%PDF-') {
    throw new HttpError(400, 'O arquivo enviado não é um PDF válido.');
  }
  return base64;
}

app.post('/api/terms', jsonParserLarge, jsonBodyValidator('terms'), requirePermission('termos'), route(async (req, res) => {
  const body = req.body || {};
  const fileData = body.fileData ? readPdfBase64(body.fileData) : null;
  const t = withId(body, 'term');

  if (fileData) {
    t.fileData = fileData;
    t.hasFile = true;
    if (!str(t.fileName)) t.fileName = `${str(t.code) || t.id}.pdf`;
  }

  if (pool && isDbConnected) {
    await upsertTerm(pool, t);
    return res.status(201).json({ success: true, data: { ...t, fileData: undefined, hasFile: !!fileData } });
  }

  // Fallback (somente com ALLOW_MEMORY_FALLBACK=true).
  // Mantém a mesma semântica do ON CONFLICT do PostgreSQL: atualiza por id e
  // preserva o PDF anterior quando a requisição não envia um novo arquivo.
  const existingIndex = memoryStore.terms.findIndex((x: any) => x.id === t.id);
  if (existingIndex >= 0) {
    const previous = memoryStore.terms[existingIndex];
    const keptFileData = fileData || previous.fileData || null;
    memoryStore.terms[existingIndex] = {
      ...previous,
      ...t,
      fileData: keptFileData,
      hasFile: !!keptFileData,
    };
  } else {
    memoryStore.terms.unshift(t);
  }
  res.status(201).json({ success: true, data: { ...t, fileData: undefined, hasFile: !!fileData } });
}));

// Download/visualização do PDF anexado ao termo (protegido pelo middleware global de /api)
// Acesso permitido apenas ao administrador ou ao colaborador dono do termo (match por e-mail).
app.get('/api/terms/:id/file', requireReadAccess, route(async (req, res) => {
  const { id } = req.params;
  const authenticatedUser = (req as any)?.user;
  const isAdmin = authenticatedUser?.role === 'admin'
    || (Array.isArray(authenticatedUser?.permissions) && authenticatedUser.permissions.includes('all'));
  const userEmail = authenticatedUser?.email;

  let fileName = 'termo.pdf';
  let fileData: string | null = null;

  if (pool && isDbConnected) {
    if (isAdmin) {
      const result = await pool.query(
        'SELECT file_name, file_data FROM terms_documents WHERE id = $1',
        [id]
      );
      if (result.rows.length === 0) throw new HttpError(404, 'Termo não encontrado.');
      fileName = str(result.rows[0].file_name) || fileName;
      fileData = result.rows[0].file_data;
    } else {
      const result = await pool.query(
        `SELECT t.file_name, t.file_data
         FROM terms_documents t
         LEFT JOIN collaborators c ON t.collaborator_id = c.id
         WHERE t.id = $1 AND c.email = $2`,
        [id, userEmail || '']
      );
      if (result.rows.length === 0) throw new HttpError(404, 'Termo não encontrado ou sem permissão.');
      fileName = str(result.rows[0].file_name) || fileName;
      fileData = result.rows[0].file_data;
    }
  } else {
    const term = memoryStore.terms.find((t: any) => t.id === id);
    if (!term) throw new HttpError(404, 'Termo não encontrado.');
    if (!isAdmin && userEmail) {
      const collab = memoryStore.collaborators?.find((c: any) => c.id === term.collaboratorId);
      if (!collab || collab.email !== userEmail) {
        throw new HttpError(403, 'Acesso negado a este termo.');
      }
    }
    fileName = str(term.fileName) || fileName;
    fileData = term.fileData || null;
  }

  if (!fileData) throw new HttpError(404, 'Este termo não possui arquivo PDF anexado.');

  const base64 = fileData.includes(',') ? fileData.slice(fileData.indexOf(',') + 1) : fileData;
  const buffer = Buffer.from(base64, 'base64');
  const safeName = fileName.replace(/["\r\n]/g, '');
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(safeName)}"`);
  res.setHeader('Cache-Control', 'private, max-age=300');
  res.send(buffer);
}));

// 10. Trilha de Auditoria
app.get('/api/audit-logs', requireReadAccess, route(async (_req, res) => {
  if (pool && isDbConnected) {
    const result = await pool.query(`
      SELECT id, action, entity_type as "entityType", entity_id as "entityId",
             entity_label as "entityLabel", details, user_name as "user",
             timestamp
      FROM audit_logs
      ORDER BY timestamp DESC
      LIMIT 200
    `);
    return res.json({ success: true, data: result.rows });
  }
  res.json({ success: true, data: memoryStore.auditLogs });
}));

// 10. Trilha de Auditoria
app.post('/api/audit-logs', route(async (req, res) => {
  // O autor da ação vem do token autenticado — nunca do corpo enviado pelo cliente.
  const authenticatedUser = (req as any).user;
  const a = {
    ...(req.body || {}),
    id: req.body?.id || `audit-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
    user: authenticatedUser?.fullName || authenticatedUser?.username || 'Operador',
  };

  if (pool && isDbConnected) {
    await insertAudit(pool, a);
    return res.status(201).json({ success: true });
  }

  // Fallback (somente com ALLOW_MEMORY_FALLBACK=true)
  memoryStore.auditLogs.unshift({
    id: a.id,
    action: a.action || 'OPERAÇÃO',
    entityType: a.entityType || 'Geral',
    entityId: a.entityId || '',
    entityLabel: a.entityLabel || '',
    details: a.details || '',
    user: a.user || 'Operador',
    timestamp: new Date().toISOString(),
  });
  res.status(201).json({ success: true });
}));

// ----------------------------------------------------------------------------
// 10.1. Privacidade de Dados (LGPD - Lei 13.709/2018)
// Art. 18: Direitos do titular (confirmação, acesso, correção, portabilidade,
// eliminação, revogação de consentimento).
// ----------------------------------------------------------------------------

/** Retorna todos os dados pessoais de um titular para exportação (portabilidade). */
function gatherPersonalData(pool: pg.Pool | null, entityType: string, entityId: string): any {
	const data: Record<string, any>[] = [];
	switch (entityType) {
		case 'collaborator':
			data.push({ entity: 'colaborador', ...gatherCollaborator(pool, entityId) });
			data.push({ entity: 'dispositivos_vinculados', data: gatherDevicesByCollaborator(pool, entityId) });
			data.push({ entity: 'linhas_vinculadas', data: gatherLinesByCollaborator(pool, entityId) });
			data.push({ entity: 'movimentacoes', data: gatherMovementsByPerson(pool, entityId) });
			data.push({ entity: 'termos', data: gatherTermsByPerson(pool, entityId) });
			break;
		case 'device':
			data.push({ entity: 'dispositivo', ...gatherDevice(pool, entityId) });
			data.push({ entity: 'movimentacoes', data: gatherMovementsByDevice(pool, entityId) });
			data.push({ entity: 'termos', data: gatherTermsByDevice(pool, entityId) });
			break;
		case 'line':
			data.push({ entity: 'linha_telefonica', ...gatherLine(pool, entityId) });
			data.push({ entity: 'movimentacoes', data: gatherMovementsByLine(pool, entityId) });
			break;
		case 'movement':
			data.push({ entity: 'movimentacao', ...gatherMovement(pool, entityId) });
			break;
		case 'term':
			data.push({ entity: 'termo', ...gatherTerm(pool, entityId) });
			break;
		default:
			throw new HttpError(400, 'Tipo de entidade inválido. Use: collaborator, device, line, movement ou term.');
	}
	return data;
}

function gatherCollaborator(pool: pg.Pool | null, id: string): any {
	if (pool) {
		const r = pool.query('SELECT id, name, registration_id, department, role, email, phone, active, created_at FROM collaborators WHERE id = $1', [id]);
		return r.then(res => res.rows[0] || null);
	}
	const c = memoryStore.collaborators.find((x: any) => x.id === id);
	return Promise.resolve(c || null);
}
function gatherDevicesByCollaborator(pool: pg.Pool | null, id: string): any {
	if (pool) {
		return pool.query('SELECT * FROM devices WHERE current_collaborator_id = $1', [id]).then(r => r.rows);
	}
	return Promise.resolve(memoryStore.devices.filter((d: any) => d.currentCollaboratorId === id));
}
function gatherLinesByCollaborator(pool: pg.Pool | null, id: string): any {
	if (pool) {
		return pool.query('SELECT * FROM phone_lines WHERE current_collaborator_id = $1', [id]).then(r => r.rows);
	}
	return Promise.resolve(memoryStore.lines.filter((l: any) => l.currentCollaboratorId === id));
}
function gatherMovementsByPerson(pool: pg.Pool | null, id: string): any {
	if (pool) {
		return pool.query(
			'SELECT * FROM movements WHERE origin_collaborator_id = $1 OR destination_collaborator_id = $1 ORDER BY movement_date DESC',
			[id]
		).then(r => r.rows);
	}
	return Promise.resolve(memoryStore.movements.filter((m: any) => m.originCollaboratorId === id || m.destinationCollaboratorId === id));
}
function gatherTermsByPerson(pool: pg.Pool | null, id: string): any {
	if (pool) {
		return pool.query('SELECT * FROM terms_documents WHERE collaborator_id = $1 ORDER BY generation_date DESC', [id]).then(r => r.rows);
	}
	return Promise.resolve(memoryStore.terms.filter((t: any) => t.collaboratorId === id));
}

function gatherDevice(pool: pg.Pool | null, id: string): any {
	if (pool) {
		return pool.query('SELECT * FROM devices WHERE id = $1', [id]).then(r => r.rows[0] || null);
	}
	return Promise.resolve(memoryStore.devices.find((d: any) => d.id === id) || null);
}
function gatherMovementsByDevice(pool: pg.Pool | null, id: string): any {
	if (pool) {
		return pool.query('SELECT * FROM movements WHERE device_id = $1 ORDER BY movement_date DESC', [id]).then(r => r.rows);
	}
	return Promise.resolve(memoryStore.movements.filter((m: any) => m.deviceId === id));
}
function gatherTermsByDevice(pool: pg.Pool | null, id: string): any {
	if (pool) {
		return pool.query('SELECT * FROM terms_documents WHERE device_id = $1 ORDER BY generation_date DESC', [id]).then(r => r.rows);
	}
	return Promise.resolve(memoryStore.terms.filter((t: any) => t.deviceId === id));
}
function gatherLine(pool: pg.Pool | null, id: string): any {
	if (pool) {
		return pool.query('SELECT * FROM phone_lines WHERE id = $1', [id]).then(r => r.rows[0] || null);
	}
	return Promise.resolve(memoryStore.lines.find((l: any) => l.id === id) || null);
}
function gatherMovementsByLine(pool: pg.Pool | null, id: string): any {
	if (pool) {
		return pool.query('SELECT * FROM movements WHERE phone_line_id = $1 ORDER BY movement_date DESC', [id]).then(r => r.rows);
	}
	return Promise.resolve(memoryStore.movements.filter((m: any) => m.phoneLineId === id));
}
function gatherMovement(pool: pg.Pool | null, id: string): any {
	if (pool) {
		return pool.query('SELECT * FROM movements WHERE id = $1', [id]).then(r => r.rows[0] || null);
	}
	return Promise.resolve(memoryStore.movements.find((m: any) => m.id === id) || null);
}
function gatherTerm(pool: pg.Pool | null, id: string): any {
	if (pool) {
		return pool.query('SELECT * FROM terms_documents WHERE id = $1', [id]).then(r => r.rows[0] || null);
	}
	return Promise.resolve(memoryStore.terms.find((t: any) => t.id === id) || null);
}

/**
 * GET /api/privacy/export/:entityType/:id
 * Exporta todos os dados pessoais de um titular (portabilidade - Art. 18, V).
 * O próprio titular ou um administrador pode solicitar.
 */
app.get('/api/privacy/export/:entityType/:id', requireAuth, route(async (req, res) => {
	const authenticatedUser = (req as any)!.user;
	const { entityType, id } = req.params;

	const validTypes = ['collaborator', 'device', 'line', 'movement', 'term'];
	if (!validTypes.includes(entityType)) {
		return res.status(400).json({ success: false, message: 'Tipo de entidade inválido.' });
	}

	// Autorização: admin acessa qualquer titular; não-admin apenas seus próprios dados.
	const isAdmin = authenticatedUser.role === 'admin';
	let ownerId: string | undefined;
	if (entityType === 'collaborator') {
		ownerId = authenticatedUser.id;
	} else if (entityType === 'device' || entityType === 'line' || entityType === 'movement' || entityType === 'term') {
		// Para outras entidades, apenas admin pode exportar (dados operacionais).
		if (!isAdmin) {
			return res.status(403).json({ success: false, message: 'Apenas administradores podem exportar dados desta entidade.' });
		}
	}

	if (!isAdmin && ownerId !== id) {
		return res.status(403).json({ success: false, message: 'Você só pode exportar seus próprios dados.' });
	}

	const records = await gatherPersonalData(pool, entityType, id);
	if (!records.length) {
		return res.status(404).json({ success: false, message: 'Nenhum dado encontrado para este titular.' });
	}

	if (pool) {
		await insertAudit(pool, {
			id: `audit-${Date.now()}`,
			action: 'EXPORTAÇÃO LGPD',
			entityType,
			entityId: id,
			entityLabel: 'Exportação de dados pessoais',
			details: `Exportação de dados pessoais (portabilidade) solicitada por ${authenticatedUser.fullName || authenticatedUser.username}.`,
			user: authenticatedUser.fullName || authenticatedUser.username,
		});
	}

	res.setHeader('Content-Type', 'application/json');
	res.setHeader('Content-Disposition', `attachment; filename="lgpd-export-${entityType}-${id}-${new Date().toISOString().slice(0, 10)}.json"`);
	res.setHeader('Cache-Control', 'private, no-store');
	return res.json({ success: true, exportedAt: new Date().toISOString(), entityType, entityId: id, data: records });
}));

/**
 * DELETE /api/privacy/:entityType/:id
 * Elimina dados pessoais de um titular (direito ao esquecimento - Art. 18, VI).
 * Só administrador pode executar; dados vinculados são anonimizados, não excluídos,
 * para preservar integridade de movimentações e termos patrimoniais.
 */
app.delete('/api/privacy/:entityType/:id', requirePermission('manage_users'), route(async (req, res) => {
	const authenticatedUser = (req as any)!.user;
	const { entityType, id } = req.params;

	const validTypes = ['collaborator', 'device', 'line'];
	if (!validTypes.includes(entityType)) {
		return res.status(400).json({ success: false, message: 'Tipo de entidade inválido para eliminação.' });
	}

	let deleted = false;
	if (pool) {
		switch (entityType) {
			case 'collaborator': {
				// Verifica se há dispositivos em custódia
				const devs = await pool.query('SELECT id FROM devices WHERE current_collaborator_id = $1 AND status = $2', [id, 'Em uso']);
				if (devs.rows.length > 0) {
					return res.status(409).json({
						success: false,
						message: 'Não é possível eliminar: existem dispositivos em custódia deste colaborador. Devolva-os ao estoque primeiro.',
					});
				}
				// Anonimiza dados pessoais em vez de excluir (preserva integridade de movimentações/termos).
				await pool.query(`UPDATE collaborators SET name = $1, registration_id = NULL, email = NULL, phone = NULL, active = FALSE WHERE id = $2`, [`COLABORADOR_ELIMINADO_${id}`, id]);
				deleted = true;
				break;
			}
			case 'device': {
				await pool.query(`UPDATE devices SET tag = $1, serial_number = NULL, imei_1 = NULL, imei_2 = NULL, notes = NULL WHERE id = $2`, [`DISPOSITIVO_ELIMINADO_${id}`, id]);
				deleted = true;
				break;
			}
			case 'line': {
				await pool.query(`UPDATE phone_lines SET phone_number = NULL, account_number = NULL, notes = NULL WHERE id = $1`, [id]);
				deleted = true;
				break;
			}
		}
	} else {
		// Fallback memória
		switch (entityType) {
			case 'collaborator': {
				const c = memoryStore.collaborators.find((x: any) => x.id === id);
				if (!c) return res.status(404).json({ success: false, message: 'Colaborador não encontrado.' });
				const hasDevice = memoryStore.devices.some((d: any) => d.currentCollaboratorId === id && d.status === 'Em uso');
				if (hasDevice) {
					return res.status(409).json({ success: false, message: 'Existem dispositivos em custódia. Devolva ao estoque primeiro.' });
				}
				c.name = `COLABORADOR_ELIMINADO_${id}`;
				c.registration_id = undefined;
				c.email = undefined;
				c.phone = undefined;
				c.active = false;
				deleted = true;
				break;
			}
			case 'device': {
				const d = memoryStore.devices.find((x: any) => x.id === id);
				if (!d) return res.status(404).json({ success: false, message: 'Dispositivo não encontrado.' });
				d.tag = `DISPOSITIVO_ELIMINADO_${id}`;
				d.serialNumber = undefined;
				d.imei1 = undefined;
				d.imei2 = undefined;
				d.notes = undefined;
				deleted = true;
				break;
			}
			case 'line': {
				const l = memoryStore.lines.find((x: any) => x.id === id);
				if (!l) return res.status(404).json({ success: false, message: 'Linha não encontrada.' });
				l.phoneNumber = undefined;
				l.accountNumber = undefined;
				l.notes = undefined;
				deleted = true;
				break;
			}
		}
	}

	if (!deleted) {
		return res.status(404).json({ success: false, message: 'Registro não encontrado.' });
	}

	if (pool) {
		await insertAudit(pool, {
			id: `audit-${Date.now()}`,
			action: 'ELIMINAÇÃO LGPD',
			entityType,
			entityId: id,
			entityLabel: 'Eliminação de dados pessoais',
			details: `Eliminação/anonymização de dados pessoais (direito ao esquecimento) executada por ${authenticatedUser.fullName || authenticatedUser.username}.`,
			user: authenticatedUser.fullName || authenticatedUser.username,
		});
	}

	return res.json({ success: true, message: `Dados pessoais da entidade ${entityType} ${id} eliminados ou anonimizados com sucesso.` });
}));

// 11. Sincronização em Lote (Upload Completo do LocalStorage para o PostgreSQL)
// Parâmetro opcional "mode": 'overwrite' (padrão) regrava registros existentes; 'insert-missing' só insere os que ainda não existem no banco.
// Cada registro é gravado em um SAVEPOINT próprio: um registro inválido NÃO derruba o lote inteiro; ele volta em "rejected" com o motivo.
app.post('/api/sync/batch-upload', jsonBodyValidator('movements'), route(async (req, res) => {
  const { devices, lines, collaborators, movements, terms, auditLogs, mode } = req.body || {};
  const overwrite = mode !== 'insert-missing';

  const rejected: { entity: string; id: string; label: string; message: string }[] = [];
  const saved = { collaborators: 0, lines: 0, devices: 0, movements: 0, terms: 0, auditLogs: 0 };

  // RBAC no lote: o login de qualquer usuário envia a base local inteira. Só são
  // gravadas as entidades para as quais o usuário tem permissão de escrita.
  const authenticatedUser = (req as any).user;
  const userPerms: string[] = Array.isArray(authenticatedUser?.permissions)
    ? authenticatedUser.permissions
    : [];
  const canWrite = (permission: string) =>
    authenticatedUser?.role === 'admin' ||
    userPerms.includes('all') ||
    userPerms.includes(permission);
  const allowed = {
    collaborators: canWrite('colaboradores_edit'),
    lines: canWrite('linhas_edit'),
    devices: canWrite('dispositivos_edit'),
    movements: canWrite('movimentacoes'),
    terms: canWrite('termos'),
    auditLogs: true,
  };
  const skipped: { entity: string; count: number; reason: string }[] = [];
  const auditUser =
    authenticatedUser?.fullName || authenticatedUser?.username || 'Operador';

  if (!pool || !isDbConnected) {
    if (!ALLOW_MEMORY_FALLBACK) {
      throw new HttpError(503, 'Banco de dados PostgreSQL indisponível. Nada foi gravado.');
    }
    // Modo contingência: nada é persistido no servidor (os dados continuam no navegador),
    // mas a resposta mantém o mesmo formato do modo PostgreSQL para o front-end.
    const payloadByEntity: Record<string, any> = { collaborators, lines, devices, movements, terms };
    for (const [entity, items] of Object.entries(payloadByEntity)) {
      if (Array.isArray(items) && items.length > 0 && !allowed[entity as keyof typeof allowed]) {
        skipped.push({
          entity,
          count: items.length,
          reason: 'Usuário sem permissão de escrita neste módulo.',
        });
      }
    }
    const accepted = (entity: keyof typeof saved, items: any) =>
      allowed[entity] && Array.isArray(items) ? items.length : 0;
    return res.json({
      success: true,
      message: 'Dados mantidos em modo contingência/memória.',
      data: {
        saved: {
          collaborators: accepted('collaborators', collaborators),
          lines: accepted('lines', lines),
          devices: accepted('devices', devices),
          movements: accepted('movements', movements),
          terms: accepted('terms', terms),
          auditLogs: Array.isArray(auditLogs) ? auditLogs.length : 0,
        },
        rejected: [],
        skipped,
      },
    });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const run = async (
      entity: keyof typeof saved,
      items: any,
      labelOf: (x: any) => string,
      fn: (x: any) => Promise<void>
    ) => {
      if (!Array.isArray(items)) return;
      if (!allowed[entity]) {
        if (items.length > 0) {
          skipped.push({
            entity,
            count: items.length,
            reason: 'Usuário sem permissão de escrita neste módulo.',
          });
        }
        return;
      }
      for (const item of items) {
        if (!item?.id) {
          rejected.push({ entity, id: '', label: labelOf(item), message: 'Registro sem identificador (id).' });
          continue;
        }
        await client.query('SAVEPOINT sp_row');
        try {
          await fn(item);
          await client.query('RELEASE SAVEPOINT sp_row');
          saved[entity]++;
        } catch (e: any) {
          await client.query('ROLLBACK TO SAVEPOINT sp_row');
          rejected.push({ entity, id: item.id, label: labelOf(item), message: toHttpError(e).message });
        }
      }
    };

    // Ordem respeita os vínculos: colaboradores → linhas → aparelhos → movimentações → termos → auditoria
    await run('collaborators', collaborators, c => c.fullName || c.name || c.id, c => upsertCollaborator(client, c, overwrite));
    await run('lines', lines, l => l.phoneNumber || l.id, l => upsertLine(client, l, overwrite));
    await run('devices', devices, d => d.assetTag || d.id, d => upsertDevice(client, d, overwrite));
    await run('movements', movements, m => m.code || m.id, m => upsertMovement(client, m, overwrite));
    await run('terms', terms, t => t.code || t.id, t => upsertTerm(client, t, overwrite));
    await run('auditLogs', auditLogs, a => a.id, a => insertAudit(client, { ...a, user: auditUser }));

    await client.query('COMMIT');
    console.log(`✅ [PostgreSQL] Lote (${overwrite ? 'overwrite' : 'insert-missing'}): ${JSON.stringify(saved)}; rejeitados: ${rejected.length}; ignorados: ${skipped.length}`);
    return res.json({
      success: true,
      message: rejected.length
        ? `${rejected.length} registro(s) foram rejeitados pelo banco de dados.`
        : 'Dados sincronizados com o PostgreSQL com sucesso!',
      data: { saved, rejected, skipped },
    });
  } catch (err: any) {
    try { await client.query('ROLLBACK'); } catch { /* ignora */ }
    throw err;
  } finally {
    client.release();
  }
}));

// 12. Limpeza / Reset Total do Banco de Dados
app.post('/api/database/reset', async (req, res) => {
  // Operação destrutiva (TRUNCATE): exige token JWT de administrador
  if ((req as any).user?.role !== 'admin') {
    return res.status(403).json({ success: false, message: 'Somente administradores autenticados podem zerar a base de dados.' });
  }
  if (pool && isDbConnected) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('TRUNCATE TABLE movements, movement_requests, terms_documents, audit_logs CASCADE;');
      await client.query('UPDATE devices SET current_collaborator_id = NULL, current_line_id = NULL;');
      await client.query('UPDATE phone_lines SET current_device_id = NULL, current_collaborator_id = NULL;');
      await client.query('TRUNCATE TABLE devices, phone_lines, collaborators CASCADE;');
      await client.query('COMMIT');
      return res.json({ success: true, message: 'Base de dados PostgreSQL zerada com sucesso.' });
    } catch (err: any) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  // Fallback
  memoryStore.devices = [];
  memoryStore.lines = [];
  memoryStore.collaborators = [];
  memoryStore.movements = [];
  memoryStore.terms = [];
  memoryStore.auditLogs = [];
  memoryStore.requests = [];
  res.json({ success: true, message: 'Base de dados local zerada com sucesso.' });
});

// 13. Backup do PostgreSQL (cópias completas em arquivo JSON no servidor)
app.get('/api/backup', requireAdmin, async (_req, res) => {
  const backups = await listBackups();
  res.json({
    success: true,
    data: {
      backups,
      intervalHours: BACKUP_INTERVAL_HOURS,
      retention: BACKUP_RETENTION,
    },
  });
});

app.post('/api/backup', requireAdmin, async (_req, res) => {
  try {
    const info = await createDatabaseBackup('manual');
    return res.status(201).json({
      success: true,
      data: info,
      message: `Backup ${info.fileName} criado com sucesso.`,
    });
  } catch (err: any) {
    return res.status(err?.status || 503).json({
      success: false,
      message: err?.message || 'Não foi possível gerar o backup no servidor.',
    });
  }
});

app.get('/api/backup/:fileName', requireAdmin, async (req, res) => {
  const rawName = req.params.fileName || '';
  const fileName = path.basename(rawName);

  if (
    fileName !== rawName ||
    !/^iane-backup-(manual|scheduled)-[A-Za-z0-9._-]+\.json$/.test(fileName)
  ) {
    return res.status(400).json({ success: false, message: 'Nome de backup inválido.' });
  }

  const fullPath = path.join(BACKUP_DIR, fileName);
  try {
    const stat = await fs.stat(fullPath);
    if (!stat.isFile()) throw Object.assign(new Error('not a file'), { code: 'ENOENT' });
  } catch {
    return res.status(404).json({ success: false, message: 'Backup não encontrado.' });
  }

  return res.download(fullPath, fileName);
});

// ----------------------------------------------------------------------------
// Integração Frontend: Vite Middleware (Dev) ou Arquivos Estáticos (Prod)
// ----------------------------------------------------------------------------
async function startServer(): Promise<import('http').Server> {
  if (process.env.SKIP_VITE !== 'true') {
    if (!isProduction) {
      const { createServer: createViteServer } = await import('vite');
      const vite = await createViteServer({
        server: { middlewareMode: true },
        appType: 'spa',
      });
      app.use(vite.middlewares);
      console.log('⚡ [Vite] Servidor de desenvolvimento montado via middleware.');
    } else {
      const distPath = path.resolve(__dirname, 'dist');
      app.use(express.static(distPath));
      app.get('*', (_req, res) => {
        res.sendFile(path.resolve(distPath, 'index.html'));
      });
      console.log(`📦 [Produção] Servindo arquivos compilados da pasta: ${distPath}`);
    }
  } else {
    console.log('ℹ️ [Vite] Frontend ignorado (SKIP_VITE=true). API disponível.');
  }

  return new Promise((resolve) => {
    const server = app.listen(PORT, process.env.LISTEN_HOST || '0.0.0.0', () => {
      console.log(`🚀 [IANE - Gestão de Dispositivos] Servidor ativo em http://0.0.0.0:${PORT}`);

      // Modo contingência sem banco: garante ao menos um admin na memória.
      if (ALLOW_MEMORY_FALLBACK && memoryStore.users.length === 0) {
        const adminUsername = str(process.env.INITIAL_ADMIN_USER) || 'admin';
        const adminPassword =
          str(process.env.INITIAL_ADMIN_PASSWORD) || randomBytes(16).toString('hex');
        const mustChange = !process.env.INITIAL_ADMIN_PASSWORD;
        const allPerms = ['all', 'dashboard', 'dispositivos', 'dispositivos_edit', 'linhas', 'linhas_edit', 'colaboradores', 'colaboradores_edit', 'movimentacoes', 'solicitacoes', 'termos', 'relatorios', 'configuracoes', 'manage_users'];
        memoryStore.users.push({
          id: `user-${Date.now()}`,
          username: adminUsername,
          passwordHash: bcrypt.hashSync(adminPassword, 10),
          fullName: 'Administrador Inicial',
          email: `${adminUsername}@iane.ind.br`,
          role: 'admin',
          permissions: allPerms,
          active: true,
          tokenVersion: 0,
          mustChangePassword: mustChange,
          createdAt: new Date().toISOString(),
        });
        if (mustChange) {
          console.log(
            `🔑 [SEGURANÇA] Primeiro administrador criado em memória (sem INITIAL_ADMIN_PASSWORD): usuário="${adminUsername}", senha="${adminPassword}". Altere esta senha no primeiro login.`
          );
        } else {
          console.log(`✅ [SEGURANÇA] Primeiro administrador criado em memória via INITIAL_ADMIN_USER: usuário="${adminUsername}".`);
        }
      }

      resolve(server);
    });
  });
}

// Em testes (NODE_ENV=test) o servidor só é iniciado quando o teste chamar startServer(),
// permitindo usar porta efêmera e encerrar o processo sem travar a suíte.
if (process.env.NODE_ENV !== 'test') {
  void startServer();
}

export { app, startServer };
