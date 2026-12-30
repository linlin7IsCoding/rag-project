import fp from 'fastify-plugin';
import { env } from '../config/env.js';
import {
  createEmbeddingProvider,
  type EmbeddingProvider,
} from '../modules/ingestion/embedder.js';

declare module 'fastify' {
  interface FastifyInstance {
    embedder: EmbeddingProvider;
  }
}

export default fp(
  async (app) => {
    app.decorate('embedder', createEmbeddingProvider(env));
  },
  { name: 'embedder' },
);
