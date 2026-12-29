/**
 * Typed server configuration. GRID_API_KEY is read here and nowhere else; it is never sent to
 * the browser, never logged, and `describeConfig` / `toJSON` redact it to a boolean.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

export type NodeEnv = 'development' | 'production' | 'test';

export type RateLimitConfig = {
  readonly windowMs: number;
  readonly api: number;
  readonly import: number;
  readonly grid: number;
};

export type AppConfig = {
  readonly port: number;
  readonly host: string;
  readonly gridApiKey: string | null;
  readonly stlDataDir: string | null;
  readonly allowedOrigin: string | null;
  readonly nodeEnv: NodeEnv;
  readonly publicDir: string;
  readonly trustProxy: boolean;
  readonly gridTimeoutMs: number;
  readonly rateLimits: RateLimitConfig;
};

export const DEFAULT_PORT = 3300;
export const DEFAULT_GRID_TIMEOUT_MS = 8000;
export const DEFAULT_RATE_LIMITS: RateLimitConfig = { windowMs: 60_000, api: 60, import: 10, grid: 20 };

type Env = Readonly<Record<string, string | undefined>>;

function readString(env: Env, name: string): string | null {
  const raw = env[name];
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function readInt(env: Env, name: string, fallback: number, min: number, max: number): number {
  const raw = readString(env, name);
  if (raw === null) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isInteger(parsed) && parsed >= min && parsed <= max ? parsed : fallback;
}

function readNodeEnv(env: Env): NodeEnv {
  const raw = readString(env, 'NODE_ENV');
  return raw === 'production' || raw === 'test' ? raw : 'development';
}

function defaultPublicDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  // Compiled: dist/server/config.js -> dist/public. Source (tsx): server/config.ts -> dist/public.
  const candidates = [path.resolve(here, '../public'), path.resolve(here, '../dist/public')];
  return candidates.find((dir) => existsSync(path.join(dir, 'index.html'))) ?? path.resolve(process.cwd(), 'dist/public');
}

/** Build a config from an environment map (no file IO besides locating the static dir). */
export function configFromEnv(env: Env): AppConfig {
  const nodeEnv = readNodeEnv(env);
  const stlDataDir = readString(env, 'STL_DATA_DIR');
  return {
    port: readInt(env, 'PORT', DEFAULT_PORT, 0, 65_535),
    host: readString(env, 'HOST') ?? (nodeEnv === 'production' ? '0.0.0.0' : '127.0.0.1'),
    gridApiKey: readString(env, 'GRID_API_KEY'),
    stlDataDir: stlDataDir === null ? null : path.resolve(stlDataDir),
    allowedOrigin: readString(env, 'ALLOWED_ORIGIN'),
    nodeEnv,
    publicDir: readString(env, 'PUBLIC_DIR') ?? defaultPublicDir(),
    trustProxy: readString(env, 'TRUST_PROXY') === '1' || readString(env, 'TRUST_PROXY') === 'true',
    gridTimeoutMs: readInt(env, 'GRID_TIMEOUT_MS', DEFAULT_GRID_TIMEOUT_MS, 500, 30_000),
    rateLimits: DEFAULT_RATE_LIMITS,
  };
}

/** Load `.env` (if present, never overriding real env vars) and return the typed config. */
export function loadConfig(): AppConfig {
  dotenv.config();
  return configFromEnv(process.env);
}

/** Apply overrides and attach a redacting `toJSON` so accidental serialisation never leaks the key. */
export function resolveConfig(base: AppConfig, overrides: Partial<AppConfig> = {}): AppConfig {
  const merged: AppConfig = { ...base, ...overrides };
  Object.defineProperty(merged, 'toJSON', { value: () => describeConfig(merged), enumerable: false });
  return Object.freeze(merged);
}

export type ConfigDescription = Omit<AppConfig, 'gridApiKey' | 'stlDataDir'> & { readonly hasGridKey: boolean; readonly hasStlDataDir: boolean };

/** Safe-to-log view of the config: the GRID key is reduced to a boolean. */
export function describeConfig(config: AppConfig): ConfigDescription {
  return {
    port: config.port,
    host: config.host,
    hasGridKey: config.gridApiKey !== null,
    hasStlDataDir: config.stlDataDir !== null,
    allowedOrigin: config.allowedOrigin,
    nodeEnv: config.nodeEnv,
    publicDir: config.publicDir,
    trustProxy: config.trustProxy,
    gridTimeoutMs: config.gridTimeoutMs,
    rateLimits: config.rateLimits,
  };
}

/** Exact-match CORS check; ALLOWED_ORIGIN may hold a comma-separated list of exact origins. */
export function isAllowedOrigin(config: AppConfig, origin: string | undefined): boolean {
  if (config.allowedOrigin === null || origin === undefined) return false;
  return config.allowedOrigin
    .split(',')
    .map((o) => o.trim())
    .filter((o) => o.length > 0)
    .includes(origin);
}
