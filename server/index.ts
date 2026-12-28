/**
 * RiftLedger API entry point. `createServer` is the testable factory (port 0 allowed);
 * the process only auto-listens when this file is executed directly.
 */
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type express from 'express';
import { type AppConfig, describeConfig, loadConfig, resolveConfig } from './config.js';
import { createApp } from './routes.js';

export type CreateServerOptions = {
  readonly port?: number;
  readonly host?: string;
  readonly config?: Partial<AppConfig>;
  readonly fetchImpl?: typeof fetch;
};

export type RunningServer = {
  readonly app: express.Express;
  readonly server: Server;
  readonly config: AppConfig;
  readonly url: string;
  readonly close: () => Promise<void>;
};

export async function createServer(options: CreateServerOptions = {}): Promise<RunningServer> {
  const config = resolveConfig(loadConfig(), {
    ...options.config,
    ...(options.port !== undefined ? { port: options.port } : {}),
    ...(options.host !== undefined ? { host: options.host } : {}),
  });
  const app = createApp(config, options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {});

  const server = await new Promise<Server>((resolve, reject) => {
    const s = app.listen(config.port, config.host);
    s.once('listening', () => resolve(s));
    s.once('error', reject);
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;

  const address = server.address() as AddressInfo | null;
  const port = address?.port ?? config.port;
  const displayHost = config.host === '0.0.0.0' || config.host === '::' ? '127.0.0.1' : config.host;

  const close = (): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      server.closeAllConnections();
      server.close((err) => (err ? reject(err) : resolve()));
    });

  return { app, server, config, url: `http://${displayHost}:${port}`, close };
}

function isMain(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  return import.meta.url === pathToFileURL(path.resolve(entry)).href;
}

if (isMain()) {
  createServer()
    .then(({ url, config, close }) => {
      console.log(`[riftledger] listening on ${url} (${config.gridApiKey !== null ? 'live GRID' : 'zero-key demo'} mode)`);
      console.log(`[riftledger] config ${JSON.stringify(describeConfig(config))}`);
      const shutdown = (): void => {
        close().finally(() => process.exit(0));
      };
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
    })
    .catch((err: unknown) => {
      console.error(`[riftledger] failed to start: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    });
}
