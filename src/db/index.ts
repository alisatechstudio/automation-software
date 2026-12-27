import { MongoClient, type Db } from 'mongodb';
import { logger } from '../logger.js';

let clientInstance: MongoClient | null = null;
let dbInstance: Db | null = null;
let lastDbError: string | null = null;

export function isDbConnected(): boolean {
  return !!dbInstance;
}

export function getLastDbError(): string | null {
  return lastDbError;
}

const ATLAS_DEFAULT_URI =
  'mongodb+srv://Vercel-Admin-atlas-copper-notebook:BNp8pQVDocNKaDwL@atlas-copper-notebook.0czlcmy.mongodb.net/?retryWrites=true&w=majority';

export async function initDatabase(
  uri =
    process.env.MONGODB_URI ||
    process.env.MONGODB_URL ||
    process.env.MONGO_URL ||
    (process.env.DATABASE_URL?.startsWith('mongodb') ? process.env.DATABASE_URL : '') ||
    ATLAS_DEFAULT_URI,
  dbName = process.env.MONGODB_DB_NAME || 'news_automation'
): Promise<Db> {
  // If already connected with the same instance, reuse it
  if (dbInstance && clientInstance) {
    return dbInstance;
  }

  try {
    const client = new MongoClient(uri, {
      maxPoolSize: 20,
      serverSelectionTimeoutMS: 15000,
      connectTimeoutMS: 15000,
    });

    await client.connect();
    const db = client.db(dbName);

    logger.info({ dbName }, 'Connected to MongoDB successfully. Initializing indexes...');

    // Initialize indexes gracefully in background without blocking the connection
    const indexPromises = [
      // Input stage
      db.collection('rss_sources').createIndex({ isActive: 1 }).catch(() => {}),
      db.collection('news_articles').createIndex({ guid: 1 }).catch(() => {}),
      db.collection('news_articles').createIndex({ link: 1 }).catch(() => {}),
      db.collection('news_articles').createIndex({ status: 1 }).catch(() => {}),
      db.collection('news_articles').createIndex({ createdAt: -1 }).catch(() => {}),
      // Output stage
      db.collection('gdrive_reel_configs').createIndex({ isActive: 1 }).catch(() => {}),
      db.collection('facebook_pages').createIndex({ isActive: 1 }).catch(() => {}),
      db.collection('youtube_channels').createIndex({ isActive: 1 }).catch(() => {}),
      db.collection('reel_logs').createIndex({ createdAt: -1 }).catch(() => {}),
      db.collection('reel_metrics').createIndex({ publishedAt: -1 }).catch(() => {}),
      db.collection('reel_metrics').createIndex({ gate: 1 }).catch(() => {}),
      db.collection('reel_metrics').createIndex({ hookVariant: 1 }).catch(() => {}),
      db.collection('youtube_upload_logs').createIndex({ createdAt: -1 }).catch(() => {}),
      db.collection('tiktok_upload_logs').createIndex({ createdAt: -1 }).catch(() => {}),
      db.collection('telegram_upload_logs').createIndex({ createdAt: -1 }).catch(() => {}),
      // App lock: one PIN record, sessions expire automatically
      db.collection('app_auth').createIndex({ key: 1 }, { unique: true }).catch(() => {}),
      db.collection('app_sessions').createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }).catch(() => {}),
    ];
    Promise.all(indexPromises).catch(() => {});

    clientInstance = client;
    dbInstance = db;
    lastDbError = null;
    return dbInstance;
  } catch (err: any) {
    lastDbError = err.message;
    logger.error({ err: err.message, uri }, 'Failed connecting to MongoDB');
    throw err;
  }
}

export function getDatabase(): Db {
  if (!dbInstance) {
    throw new Error('MongoDB database not initialized. Call initDatabase() first.');
  }
  return dbInstance;
}

export async function closeDatabase(): Promise<void> {
  if (clientInstance) {
    await clientInstance.close();
    clientInstance = null;
    dbInstance = null;
    logger.info('MongoDB connection closed.');
  }
}
