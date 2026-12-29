import 'dotenv/config';
import { defineConfig } from 'prisma/config';

const schema = process.env.PRISMA_SCHEMA || 'prisma/schema.prisma';
const isPostgres = schema.includes('postgres');
const fallbackUrl = isPostgres
  ? 'postgresql://trafficpulse:trafficpulse@127.0.0.1:5432/trafficpulse?schema=public'
  : 'file:./dev.db';

export default defineConfig({
  schema,
  datasource: {
    url: process.env.DATABASE_URL || fallbackUrl,
  },
});
