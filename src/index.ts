import { InputPipelineService } from './pipeline/input-pipeline.js';
import { OutputPipelineService } from './pipeline/output-pipeline.js';
import { createServer } from './server/app.js';
import { initDatabase, closeDatabase } from './db/index.js';
import { config } from './config/env.js';
import {
  ensureConfigVariableIndexes,
  loadConfigVariables,
  migrateLegacySettings,
  seedConfigVariablesFromEnv,
} from './config/variables.js';
import { logger } from './logger.js';

async function main() {
  logger.info('================================================================');
  logger.info('   ⚡ Unified Automation (Input & Output Pipelines)           ');
  logger.info('================================================================');

  try {
    await initDatabase(config.MONGODB_URI, config.MONGODB_DB_NAME);
    logger.info('Connected to MongoDB database.');
  } catch (dbErr: any) {
    logger.warn({ err: dbErr.message }, 'MongoDB not connected, running with fallback defaults.');
  }

  // Configuration lives in the `config_variables` table, so it must be loaded
  // *before* the pipelines are constructed — every service reads `config` in its
  // constructor. Order: migrate legacy rows, seed from env on a fresh install,
  // then load (DB values win over .env / host env vars).
  try {
    await ensureConfigVariableIndexes();
    await migrateLegacySettings();
    await seedConfigVariablesFromEnv(false);
    await loadConfigVariables();
    logger.info('Configuration variables loaded from database.');
  } catch (cfgErr: any) {
    logger.warn(
      { err: cfgErr?.message || cfgErr },
      'Could not load configuration variables from database; falling back to environment.'
    );
  }

  const inputPipeline = new InputPipelineService();
  const outputPipeline = new OutputPipelineService();
  const app = createServer(inputPipeline, outputPipeline);

  const server = app.listen(config.PORT, () => {
    logger.info(`Unified Server running on http://localhost:${config.PORT}`);
    logger.info(`Cron-job.org Webhook endpoints:`);
    logger.info(`  Input:  http://localhost:${config.PORT}/api/cron/full`);
    logger.info(`  Output: http://localhost:${config.PORT}/api/cron/output`);
  });

  const shutdown = async () => {
    logger.info('Shutting down Unified Automation cleanly...');
    server.close(async () => {
      await closeDatabase().catch(() => {});
      logger.info('Unified Automation stopped.');
      process.exit(0);
    });
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  logger.fatal({ err: err.message, stack: err.stack }, 'Fatal Unified Automation startup crash');
  process.exit(1);
});
