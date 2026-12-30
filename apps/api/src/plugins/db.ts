import fp from 'fastify-plugin';
import { createDb, type Database, type DbClient } from '../db/client.js';

declare module 'fastify' {
  interface FastifyInstance {
    db: Database;
    dbClient: DbClient;
  }
}

export interface DbPluginOptions {
  url: string;
}

export default fp<DbPluginOptions>(
  async (app, opts) => {
    const { db, client } = createDb(opts.url);
    app.decorate('db', db);
    app.decorate('dbClient', client);
    app.addHook('onClose', async () => {
      await client.end({ timeout: 5 });
    });
  },
  { name: 'db' },
);
