import 'dotenv/config';
import dns from 'dns';
import mongoose from 'mongoose';
import { buildApp } from '@/app';

// Configure public DNS resolution for Atlas SRV queries only when explicitly opted-in
if (process.env.FORCE_PUBLIC_DNS === 'true') {
  try {
    dns.setServers(['8.8.8.8', '1.1.1.1']);
  } catch {
    // Fall back to system resolver
  }
}

export let dbConnectionState: 'connected' | 'degraded_in_memory' | 'connecting' | 'disconnected' =
  'disconnected';

async function start() {
  const app = await buildApp();
  const port = Number(process.env.PORT ?? 4000);
  const host = process.env.HOST ?? '0.0.0.0';

  let isShuttingDown = false;
  const gracefulShutdown = async (signal: string) => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    app.log.info(`Received ${signal}. Starting graceful shutdown...`);
    try {
      await app.close();
      if (mongoose.connection.readyState !== 0) {
        await mongoose.connection.close();
      }
      dbConnectionState = 'disconnected';
      app.log.info('Graceful shutdown completed.');
      process.exit(0);
    } catch (err) {
      app.log.error(err, 'Error during graceful shutdown');
      process.exit(1);
    }
  };

  process.on('SIGTERM', () => void gracefulShutdown('SIGTERM'));
  process.on('SIGINT', () => void gracefulShutdown('SIGINT'));

  mongoose.connection.on('connected', () => {
    dbConnectionState = 'connected';
  });
  mongoose.connection.on('disconnected', () => {
    if (!isShuttingDown) {
      dbConnectionState = 'degraded_in_memory';
    }
  });
  mongoose.connection.on('error', () => {
    dbConnectionState = 'degraded_in_memory';
  });

  const mongoUri = process.env.MONGODB_URI || process.env.DATABASE_URL;
  if (mongoUri) {
    try {
      dbConnectionState = 'connecting';
      await mongoose.connect(mongoUri, { serverSelectionTimeoutMS: 5000 });
      dbConnectionState = 'connected';
      app.log.info(`Connected to MongoDB Atlas database: ${mongoose.connection.name}`);
    } catch (err: any) {
      dbConnectionState = 'degraded_in_memory';
      app.log.warn(`MongoDB Atlas connection notice: ${err.message}. Running in resilient local/offline mode.`);
    }
  } else {
    dbConnectionState = 'degraded_in_memory';
  }

  try {
    await app.listen({ port, host });
    app.log.info(`TravelReel API listening on http://${host}:${port} (db=${dbConnectionState})`);
  } catch (err) {
    app.log.error(err);
    process.exit(1);
  }
}

start();
