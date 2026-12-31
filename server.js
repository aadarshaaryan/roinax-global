import 'dotenv/config';
import app from './src/app.js';
import prisma from './src/lib/prisma.js';

const PORT = process.env.PORT || 3000;

const server = app.listen(PORT, async () => {
  try {
    await prisma.$connect();
    console.log('[ROINAX] Prisma connected to PostgreSQL');
    console.log(`[ROINAX] Server live on http://localhost:${PORT}`);
  } catch (err) {
    console.error('[ROINAX] Database connection error:', err.message);
  }
});

process.on('SIGTERM', async () => {
  server.close(async () => {
    await prisma.$disconnect();
    process.exit(0);
  });
});