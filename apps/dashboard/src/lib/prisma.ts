import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaBetterSqlite3 } from '@prisma/adapter-better-sqlite3';
import { PrismaClient } from '../generated/prisma/client';

const rawUrl = process.env.DATABASE_URL;
const isBuildPhase = process.env.NEXT_PHASE === 'phase-production-build';
const wantsPostgres = (process.env.PRISMA_SCHEMA || '').includes('postgres');
const fallbackUrl = wantsPostgres
  ? 'postgresql://placeholder:placeholder@127.0.0.1:5432/trafficpulse'
  : 'file:./dev.db';

if (!rawUrl) {
  // Next build imports route modules without runtime env. Enforce at runtime only.
  if (process.env.NODE_ENV === 'production' && !isBuildPhase) {
    throw new Error('DATABASE_URL must be set in production.');
  }
  process.env.DATABASE_URL = fallbackUrl;
}

const databaseUrl = rawUrl || process.env.DATABASE_URL || fallbackUrl;

function createAdapter(url: string) {
  if (url.startsWith('postgres://') || url.startsWith('postgresql://')) {
    return new PrismaPg({
      connectionString: url,
      connectionTimeoutMillis: 5_000,
    });
  }
  return new PrismaBetterSqlite3({ url });
}

const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient };

export const prisma =
  globalForPrisma.prisma ??
  new PrismaClient({
    adapter: createAdapter(databaseUrl),
    log: process.env.NODE_ENV === 'development' ? ['warn', 'error'] : ['error'],
  });

if (process.env.NODE_ENV !== 'production') {
  globalForPrisma.prisma = prisma;
}
