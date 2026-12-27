import crypto from 'crypto';
import path from 'path';
import fs from 'fs';
import { getDatabase, isDbConnected, initDatabase } from '../db/index.js';
import { NewsArticle, RssSource, Setting, ArticleStatus } from '../db/schema.js';
import { RssParserService, ParsedArticle } from '../services/rss/parser.js';
import { ReelVideoRenderer, type ReelRenderMetadata } from '../services/renderer/reel.js';
import { CanvasCardRenderer } from '../services/renderer/canvas.js';
import { GoogleDriveUploader } from '../services/gdrive/uploader.js';
import {
  generateTrendingNewsHashtags,
  generateViralReelHashtags,
  isEnglishText,
} from '../config/constants.js';
import { config } from '../config/env.js';

export interface SourceInputResult {
  sourceId: string;
  sourceName: string;
  folderId: string;
  totalFetched: number;
  newArticlesFound: number;
  reelsCreated: number;
  uploadedToDrive: number;
  skippedDuplicate: number;
  skippedTooOld: number;
  articles: Array<{
    title: string;
    gdriveFileId?: string;
    filename?: string;
    status: string;
  }>;
  error?: string;
}

export interface InputCronResult {
  success: boolean;
  timestamp: string;
  durationMs: number;
  sourcesProcessed: number;
  totalFetched: number;
  totalReelsCreated: number;
  totalUploadedToDrive: number;
  results: SourceInputResult[];
  error?: string;
}

export interface PipelineJobState {
  isRunning: boolean;
  stage: string;
  progressPercent: number;
  logs: string[];
  startedAt: string | null;
  completedAt: string | null;
  lastResult: InputCronResult | null;
  lastError: string | null;
}

export interface InputCronOptions {
  sourceId?: string;
  folderId?: string;
  pageId?: string;
  force?: boolean;
  maxArticlesPerSource?: number;
  limit?: number;
  allSources?: boolean;
}

export class InputPipelineService {
  private parserService: RssParserService;
  private reelRenderer: ReelVideoRenderer;
  private canvasRenderer: CanvasCardRenderer;
  private gdriveUploader: GoogleDriveUploader;
  private isRunning: boolean = false;
  private activeFolders: Set<string> = new Set<string>();
  private isGlobalRunning: boolean = false;
  private executionQueue: Promise<void> = Promise.resolve();
  private jobState: PipelineJobState = {
    isRunning: false,
    stage: 'idle',
    progressPercent: 0,
    logs: [],
    startedAt: null,
    completedAt: null,
    lastResult: null,
    lastError: null,
  };

  constructor() {
    this.parserService = new RssParserService();
    this.reelRenderer = new ReelVideoRenderer();
    this.canvasRenderer = new CanvasCardRenderer();
    this.gdriveUploader = new GoogleDriveUploader();
  }

  public getJobState(): PipelineJobState {
    return this.jobState;
  }

  public isJobRunning(folderId?: string): boolean {
    if (folderId) {
      const clean = this.gdriveUploader.extractFolderId(folderId) || folderId.trim().toLowerCase();
      return this.activeFolders.has(clean) || this.isGlobalRunning;
    }
    return this.isGlobalRunning || this.activeFolders.size > 0;
  }

  public addLog(msg: string) {
    const time = new Date().toLocaleTimeString('en-US', { hour12: false });
    const line = `[${time}] ${msg}`;
    console.log(`[InputPipeline] ${msg}`);
    this.jobState.logs.push(line);
    if (this.jobState.logs.length > 80) {
      this.jobState.logs.shift();
    }
  }

  /**
   * Resolves the TTS chain for a source. English feeds use universal/free
   * voices first so they never consume Bangla/credited TTS quotas; Bangla feeds
   * keep Gemini/Charon first. Values come from config_variables, loaded into
   * process.env on boot and on every settings rebuild.
   */
  private resolveTtsProviderOrder(source?: {
    name?: string;
    pageName?: string;
    templateId?: string;
    isEnglish?: boolean;
  }): string | undefined {
    const name = String(source?.name || source?.pageName || '').toLowerCase();
    const template = String(source?.templateId || '').toLowerCase();
    if (/trending\s*news|trendingnews/.test(name) || /trendingnews/.test(template)) {
      return process.env.TTS_PROVIDER_ORDER_TRENDING_NEWS_WORLD || undefined;
    }
    if (/bd\s*news|bdnews/.test(name) || /bdnews/.test(template)) {
      return process.env.TTS_PROVIDER_ORDER_BD_NEWS || undefined;
    }
    return undefined;
  }

  /**
   * Renders a reel, retrying once on a transient FFmpeg failure.
   *
   * FFmpeg occasionally exits with a bare status (observed: `code 5` with no
   * stderr) while the same input renders fine on the next attempt — a flake in
   * the child process rather than a bad reel. Without a retry, one flake marked
   * the article `failed` and it never reached Drive. Genuine input errors repeat
   * on the second attempt and still surface to the caller.
   */
  private async renderReelWithRetry(
    args: Parameters<ReelVideoRenderer['renderReel']>[0],
    attempts = 2
  ): Promise<Buffer> {
    let lastErr: any;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        return await this.reelRenderer.renderReel(args);
      } catch (err: any) {
        lastErr = err;
        const msg = String(err?.message || err);
        const transient =
          /FFmpeg exited with code \d+:?\s*$/i.test(msg) ||
          /spawn|EPIPE|ECONNRESET|EAGAIN|killed by signal/i.test(msg);
        if (attempt < attempts && transient) {
          this.addLog(`⚠️ Render attempt ${attempt} failed (${msg.slice(0, 80)}); retrying once...`);
          continue;
        }
        throw err;
      }
    }
    throw lastErr;
  }

  public getParser(): RssParserService {
    return this.parserService;
  }

  public getReelRenderer(): ReelVideoRenderer {
    return this.reelRenderer;
  }

  public getCanvasRenderer(): CanvasCardRenderer {
    return this.canvasRenderer;
  }

  public getUploader(): GoogleDriveUploader {
    return this.gdriveUploader;
  }

  public sanitizeFilename(title: string): string {
    return title
      .replace(/[\\/:*?"<>|]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 90);
  }

  public async runInputCron(options?: {
    sourceId?: string;
    folderId?: string;
    pageId?: string;
    force?: boolean;
    maxArticlesPerSource?: number;
    limit?: number;
    allSources?: boolean;
  }): Promise<InputCronResult> {
    const startTime = Date.now();
    const folderLockKey = options?.folderId
      ? (this.gdriveUploader.extractFolderId(options.folderId) || options.folderId.trim().toLowerCase())
      : null;

    if (!options?.force) {
      if (folderLockKey) {
        if (this.activeFolders.has(folderLockKey) || this.isGlobalRunning) {
          return {
            success: false,
            timestamp: new Date().toISOString(),
            durationMs: 0,
            sourcesProcessed: 0,
            totalFetched: 0,
            totalReelsCreated: 0,
            totalUploadedToDrive: 0,
            results: [],
            error: `Input Cron for folder "${options?.folderId}" already in progress. Please wait for current run to finish.`,
          };
        }
      } else {
        if (this.isGlobalRunning || this.activeFolders.size > 0) {
          return {
            success: false,
            timestamp: new Date().toISOString(),
            durationMs: 0,
            sourcesProcessed: 0,
            totalFetched: 0,
            totalReelsCreated: 0,
            totalUploadedToDrive: 0,
            results: [],
            error: 'Input Cron already in progress. Please wait for current run to finish.',
          };
        }
      }
    }

    if (folderLockKey) {
      this.activeFolders.add(folderLockKey);
    } else {
      this.isGlobalRunning = true;
    }
    this.isRunning = true;

    // Serialize concurrent folder runs on the same host so FFmpeg processes never compete for 512MB RAM
    const previousExecution = this.executionQueue;
    let releaseQueue!: () => void;
    this.executionQueue = new Promise<void>((resolve) => {
      releaseQueue = resolve;
    });
    await previousExecution.catch(() => {});

    this.jobState.isRunning = true;
    this.jobState.stage = 'starting';
    this.jobState.progressPercent = 5;
    this.jobState.logs = [];
    this.jobState.startedAt = new Date().toISOString();
    this.jobState.completedAt = null;
    this.jobState.lastError = null;
    this.addLog(`🚀 Starting Input Automation cycle${folderLockKey ? ` [Folder: ${options?.folderId}]` : ' [Global]'}...`);

    try {
      if (!isDbConnected()) {
        try {
          this.addLog('Connecting to database...');
          await initDatabase(config.MONGODB_URI, config.MONGODB_DB_NAME);
          this.addLog('✓ Connected to MongoDB Atlas.');
        } catch (dbErr: any) {
          this.addLog(`Note: MongoDB connection warning: ${dbErr.message}`);
          console.warn('[InputPipeline] Note: MongoDB connection warning:', dbErr.message);
        }
      }

      let allSources: RssSource[] = [];
      let dbAvailable = false;
      let sourcesCol: any = null;
      let articlesCol: any = null;
      let settingsCol: any = null;

      try {
        const db = getDatabase();
        sourcesCol = db.collection<RssSource>('rss_sources');
        articlesCol = db.collection<NewsArticle>('news_articles');
        settingsCol = db.collection<Setting>('settings');
        allSources = await sourcesCol.find({}).toArray();
        dbAvailable = true;
      } catch (findErr: any) {
        console.warn('[InputPipeline] Could not query sources collection from DB:', findErr.message);
      }

      // If no DB sources, provide fallback default sources
      if (allSources.length === 0) {
        allSources = [
          {
            _id: 'default_bdnews',
            name: 'BD News 24/7',
            url: 'https://bdnews.site/rss.php',
            pageId: 'default',
            templateId: 'template-canva-bdnews',
            gdriveFolderId: config.GDRIVE_FOLDER_ID,
            reelTheme: 'canva-studio-rotate',
            reelDuration: config.REEL_DEFAULT_DURATION,
            isActive: true,
            createdAt: new Date(),
            updatedAt: new Date(),
          },
          {
            _id: 'default_trendingnews',
            name: 'Trending News World',
            url: 'https://trendingnews.world/rss.xml',
            pageId: 'trending',
            templateId: 'template-trendingnews-breaking',
            gdriveFolderId: config.GDRIVE_FOLDER_ID,
            reelTheme: 'canva-studio-rotate',
            reelDuration: config.REEL_DEFAULT_DURATION,
            isActive: true,
            createdAt: new Date(),
            updatedAt: new Date(),
          },
        ];
      }

      let activeSources = allSources.filter((s: any) => {
        const act = s.isActive ?? s.is_active ?? true;
        return act !== false && act !== 0 && act !== '0' && act !== 'false';
      });

      if (options?.sourceId) {
        activeSources = activeSources.filter((s) => s._id === options.sourceId);
      } else if (options?.folderId) {
        const rawTarget = options.folderId.trim();
        const cleanTarget = this.gdriveUploader.extractFolderId(rawTarget);

        let matched = activeSources.filter((s: any) => {
          const directFid = this.gdriveUploader.extractFolderId(
            s.gdriveFolderId || s.gdriveFolderUrlOrId || s.gdrive_folder_url || config.GDRIVE_FOLDER_ID || ''
          );
          return Boolean(cleanTarget && directFid === cleanTarget);
        });

        // If no match by exact clean Drive ID, try matching by slug / source name / pageId
        if (matched.length === 0) {
          const targetLower = rawTarget.toLowerCase().replace(/[^a-z0-9]/g, '');
          matched = activeSources.filter((s: any) => {
            const nameLower = (s.name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
            const pageLower = (s.pageId || '').toLowerCase().replace(/[^a-z0-9]/g, '');
            return nameLower.includes(targetLower) || targetLower.includes(nameLower) || (pageLower && pageLower === targetLower);
          });
        }

        if (matched.length === 0) {
          this.addLog(`⚠️ Notice: No active RSS sources matched folder or alias "${options.folderId}".`);
        } else {
          this.addLog(`🎯 Folder-wise run: Found ${matched.length} source(s) matching "${options.folderId}".`);
        }

        activeSources = matched;

        // If multiple sources match the folder and not allSources, rotate to the least recently polled
        if (activeSources.length > 1 && !options?.allSources) {
          activeSources.sort((a: any, b: any) => {
            const timeA = a.lastPolledAt ? new Date(a.lastPolledAt).getTime() : 0;
            const timeB = b.lastPolledAt ? new Date(b.lastPolledAt).getTime() : 0;
            return timeA - timeB;
          });
          activeSources = [activeSources[0]];
        }
      } else if (options?.pageId && options.pageId !== 'all') {
        activeSources = activeSources.filter((s: any) => (s.pageId || s.page_id) === options.pageId);
      } else if (!options?.allSources && activeSources.length > 1) {
        activeSources.sort((a: any, b: any) => {
          const timeA = a.lastPolledAt ? new Date(a.lastPolledAt).getTime() : 0;
          const timeB = b.lastPolledAt ? new Date(b.lastPolledAt).getTime() : 0;
          return timeA - timeB;
        });
        activeSources = [activeSources[0]];
      }

      this.addLog(`📥 Evaluating ${activeSources.length} active source(s)...`);
      this.jobState.stage = 'evaluating_sources';

      const maxAgeHours = config.MAX_ARTICLE_AGE_HOURS;
      const cutoffTime = new Date(Date.now() - maxAgeHours * 60 * 60 * 1000);
      const maxPerSource = options?.limit || options?.maxArticlesPerSource || 1;

      const sourceResults: SourceInputResult[] = [];
      let grandTotalFetched = 0;
      let grandTotalReelsCreated = 0;
      let grandTotalUploadedToDrive = 0;
      let grandTotalFailures = 0;
      let firstFailureMessage: string | null = null;

      for (const source of activeSources) {
        this.addLog(`📡 Fetching source: "${source.name}" (${source.url})...`);
        this.jobState.stage = 'fetching_rss';
        const folderId = this.gdriveUploader.extractFolderId(
          source.gdriveFolderId || source.gdriveFolderUrlOrId || options?.folderId || config.GDRIVE_FOLDER_ID || ''
        );

        let fetchedItems: any[] = [];
        try {
          fetchedItems = await this.parserService.fetchAndParse(source.url);
        } catch (fetchErr: any) {
          console.error(`[InputPipeline] Error fetching RSS from "${source.name}":`, fetchErr.message);
          sourceResults.push({
            sourceId: source._id,
            sourceName: source.name,
            folderId,
            totalFetched: 0,
            newArticlesFound: 0,
            reelsCreated: 0,
            uploadedToDrive: 0,
            skippedDuplicate: 0,
            skippedTooOld: 0,
            articles: [],
            error: `Failed to fetch RSS: ${fetchErr.message}`,
          });
          continue;
        }

        fetchedItems.sort((a, b) => b.pubDate.getTime() - a.pubDate.getTime());
        const allOlderThanCutoff =
          fetchedItems.length > 0 && fetchedItems.every((it) => it.pubDate < cutoffTime);

        let newArticlesFound = 0;
        let skippedDuplicate = 0;
        let skippedTooOld = 0;
        let reelsCreated = 0;
        let uploadedToDrive = 0;
        let sourceLastError: string | null = null;
        const processedArticles: SourceInputResult['articles'] = [];

        const targetItems: any[] = [];
        for (const item of fetchedItems) {
          if (targetItems.length >= maxPerSource) break;

          if (options?.force) {
            targetItems.push(item);
            break;
          }

          if (item.pubDate < cutoffTime && !allOlderThanCutoff) {
            skippedTooOld++;
            continue;
          }

          if (dbAvailable && articlesCol) {
            const existing = await articlesCol.findOne({
              $or: [{ guid: item.guid }, { link: item.link }],
            });
            const hasRealDriveFile =
              Boolean(existing?.gdriveFileId) && !existing?.gdriveFileId?.startsWith('local_');
            const alreadyInDrive =
              existing &&
              ((existing.status === 'uploaded_to_drive' && hasRealDriveFile) ||
                (existing.status === 'published' && hasRealDriveFile) ||
                hasRealDriveFile);

            if (alreadyInDrive) {
              skippedDuplicate++;
              continue;
            }
          }

          targetItems.push(item);
        }

        for (const item of targetItems) {
          newArticlesFound++;
          const articleId = crypto.randomUUID();

          const isEnglish =
            Boolean(source.templateId && source.templateId.includes('trendingnews')) ||
            isEnglishText(item.title) ||
            isEnglishText(item.category || '');

          let effectiveCategory = item.category || (isEnglish ? 'BREAKING NEWS' : 'বিশেষ খবর');
          if (isEnglish) effectiveCategory = effectiveCategory.toUpperCase();

          const effectiveWebsite = isEnglish ? 'https://trendingnews.world' : 'https://bdnews.site';
          const targetTheme = source.reelTheme || config.REEL_DEFAULT_THEME;
          const reelDuration = Math.min(5, source.reelDuration ? Math.min(source.reelDuration, 5) : 4.5);

          if (item.link && (!item.imageUrl || (item.description || '').length < 500)) {
            try {
              const scraped = await this.parserService.scrapeArticleDetails(item.link);
              if (!item.imageUrl && scraped.imageUrl) {
                item.imageUrl = scraped.imageUrl;
              }
              if (scraped.fullText && scraped.fullText.length > (item.description || '').length + 60) {
                item.description = scraped.fullText;
              }
            } catch {}
          }

          this.addLog(
            `🎬 Rendering Reel for: "${item.title.substring(0, 45)}..." (Theme: ${targetTheme}, Duration: auto-matched to full description)...`
          );
          this.jobState.stage = 'rendering_reel';

          let reelBuffer: Buffer | null = null;
          let renderError: string | null = null;
          let reelMeta: ReelRenderMetadata | null = null;
          try {
            reelBuffer = await this.renderReelWithRetry({
              headline: item.title,
              category: effectiveCategory,
              imageUrl: item.imageUrl || undefined,
              sourceUrl: item.link || undefined,
              theme: targetTheme,
              durationSeconds: reelDuration,
              fps: 30,
              aspectRatio: '9:16',
              website: effectiveWebsite,
              isEnglish,
              pageName: source.name,
              pageId: source.pageId,
              description: item.description || undefined,
              ttsProviderOrder: this.resolveTtsProviderOrder({
                name: source.name,
                templateId: source.templateId,
                isEnglish,
              }),
              onMetadata: (meta) => {
                reelMeta = meta;
              },
            });
            reelsCreated++;
            grandTotalReelsCreated++;
          } catch (renderErr: any) {
            renderError = renderErr?.message || String(renderErr);
            sourceLastError = renderError;
            grandTotalFailures++;
            if (!firstFailureMessage) firstFailureMessage = renderError;
            this.addLog(`❌ Reel render failed for "${item.title.substring(0, 45)}...": ${renderError}`);
            console.warn(`[InputPipeline] Reel render error: ${renderError}`);
          }

          let gdriveFileId: string | null = null;
          let filename: string = '';

          if (reelBuffer) {
            const hashtags = isEnglish
              ? generateTrendingNewsHashtags({ category: effectiveCategory, headline: item.title })
              : generateViralReelHashtags({ category: effectiveCategory, headline: item.title });

            const cleanHeadline = this.sanitizeFilename(item.title);
            const firstTag = hashtags.split(' ')[0] || '#Shorts';
            filename = `${cleanHeadline} ${firstTag}.mp4`;

            this.addLog(
              `☁️ Uploading reel "${filename}" to Google Drive folder "${folderId}"...`
            );
            this.jobState.stage = 'uploading_drive';

            try {
              const uploadRes = await this.gdriveUploader.uploadVideo({
                folderId,
                videoBuffer: reelBuffer,
                filename,
              });

              if (uploadRes.success && !uploadRes.isLocalFallback && uploadRes.fileId && !uploadRes.fileId.startsWith('local_')) {
                gdriveFileId = uploadRes.fileId;
                uploadedToDrive++;
                grandTotalUploadedToDrive++;
                this.addLog(`✓ Saved to Google Drive! File ID: ${gdriveFileId}`);
                console.log(`✓ [InputPipeline] Saved to Drive folder! (ID: ${gdriveFileId})`);
              } else {
                const failReason = uploadRes.error || (uploadRes.isLocalFallback ? 'Saved to local temp only (Google Drive upload failed)' : 'Drive upload failed');
                sourceLastError = failReason;
                grandTotalFailures++;
                if (!firstFailureMessage) firstFailureMessage = failReason;
                this.addLog(`⚠️ Google Drive upload failed for "${filename}": ${failReason}`);
                console.warn(`[InputPipeline] ⚠️ Google Drive upload failed for "${filename}": ${failReason}`);
              }
            } catch (upErr: any) {
              sourceLastError = upErr?.message || String(upErr);
              grandTotalFailures++;
              if (!firstFailureMessage) firstFailureMessage = sourceLastError;
              this.addLog(`❌ Google Drive upload error: ${sourceLastError}`);
              console.error('[InputPipeline] Drive upload failed:', sourceLastError);
            }

            const isReallyUploaded = !!gdriveFileId && !gdriveFileId.startsWith('local_');
            if (dbAvailable && articlesCol) {
              try {
                await articlesCol.updateOne(
                  { $or: [{ guid: item.guid }, { link: item.link }] },
                  {
                    $set: {
                      sourceId: source._id,
                      guid: item.guid,
                      link: item.link,
                      title: item.title,
                      description: item.description || '',
                      category: effectiveCategory,
                      pubDate: item.pubDate,
                      imageUrl: item.imageUrl || null,
                      status: isReallyUploaded ? 'uploaded_to_drive' : 'rendered',
                      gdriveFileId: isReallyUploaded ? gdriveFileId : null,
                      gdriveFolderId: folderId,
                      gdriveUploadStatus: isReallyUploaded ? 'uploaded' : 'failed',
                      error: isReallyUploaded ? null : sourceLastError,
                      reelHook: (reelMeta as ReelRenderMetadata | null)?.hook ?? null,
                      hookVariant: (reelMeta as ReelRenderMetadata | null)?.hookVariant ?? null,
                      hookVariants: (reelMeta as ReelRenderMetadata | null)?.hookVariants ?? [],
                      hookIsSpoken: (reelMeta as ReelRenderMetadata | null)?.hookIsSpoken ?? null,
                      reelDurationSec: (reelMeta as ReelRenderMetadata | null)?.durationSeconds ?? null,
                      updatedAt: new Date(),
                    },
                    $setOnInsert: {
                      _id: articleId,
                      createdAt: new Date(),
                    },
                  },
                  { upsert: true }
                );
              } catch (dbErr: any) {
                console.warn('[InputPipeline] DB update note:', dbErr.message);
              }
            }
          } else if (renderError && dbAvailable && articlesCol) {
            try {
              await articlesCol.updateOne(
                { $or: [{ guid: item.guid }, { link: item.link }] },
                {
                  $set: {
                    sourceId: source._id,
                    guid: item.guid,
                    link: item.link,
                    title: item.title,
                    description: item.description || '',
                    category: effectiveCategory,
                    pubDate: item.pubDate,
                    imageUrl: item.imageUrl || null,
                    status: 'failed',
                    error: renderError,
                    updatedAt: new Date(),
                  },
                  $setOnInsert: {
                    _id: articleId,
                    createdAt: new Date(),
                  },
                },
                { upsert: true }
              );
            } catch (dbErr: any) {
              console.warn('[InputPipeline] DB failure record note:', dbErr.message);
            }
          }

          const isReallyUploaded = !!gdriveFileId && !gdriveFileId.startsWith('local_');
          processedArticles.push({
            title: item.title,
            gdriveFileId: isReallyUploaded && gdriveFileId ? gdriveFileId : undefined,
            filename,
            status: isReallyUploaded ? 'uploaded_to_drive' : reelBuffer ? 'rendered' : renderError ? 'failed' : 'skipped',
          });
        }

        if (dbAvailable && sourcesCol) {
          try {
            await sourcesCol.updateOne(
              { _id: source._id },
              {
                $set: {
                  lastPolledAt: new Date(),
                  lastReelsCreated: reelsCreated,
                  lastUploadedToDrive: uploadedToDrive,
                  lastError: uploadedToDrive > 0 ? null : sourceLastError,
                  updatedAt: new Date(),
                },
              }
            );
          } catch {}
        }

        const effectiveFetchedCount = targetItems.length > 0 ? targetItems.length : 1;
        grandTotalFetched += effectiveFetchedCount;

        sourceResults.push({
          sourceId: source._id,
          sourceName: source.name,
          folderId,
          totalFetched: effectiveFetchedCount,
          newArticlesFound,
          reelsCreated,
          uploadedToDrive,
          skippedDuplicate,
          skippedTooOld,
          articles: processedArticles,
          ...(sourceLastError && uploadedToDrive === 0 ? { error: sourceLastError } : {}),
        });
      }

      const totalDuration = Date.now() - startTime;
      const cycleError =
        grandTotalReelsCreated > 0 && grandTotalUploadedToDrive === 0
          ? `Google Drive upload failed: ${this.gdriveUploader.lastAuthError || this.gdriveUploader.lastUploadError || firstFailureMessage || 'Check Drive refresh token'}`
          : grandTotalFailures > 0 && grandTotalUploadedToDrive === 0
          ? `Reel creation failed: ${firstFailureMessage || 'Unknown render error'}`
          : null;

      let summaryMsg = `✓ Cycle Complete in ${totalDuration}ms: Generated ${grandTotalReelsCreated} reel(s), uploaded ${grandTotalUploadedToDrive} to Drive!`;
      if (cycleError) {
        summaryMsg = `⚠️ Cycle Complete with errors in ${totalDuration}ms: ${cycleError}`;
      }

      console.log(`\n[InputPipeline] ${summaryMsg}`);

      const result: InputCronResult = {
        success: !cycleError,
        timestamp: new Date().toISOString(),
        durationMs: totalDuration,
        sourcesProcessed: activeSources.length,
        totalFetched: grandTotalFetched,
        totalReelsCreated: grandTotalReelsCreated,
        totalUploadedToDrive: grandTotalUploadedToDrive,
        results: sourceResults,
        ...(cycleError ? { error: cycleError } : {}),
      };

      this.jobState.isRunning = false;
      this.jobState.stage = cycleError ? 'error' : 'completed';
      this.jobState.progressPercent = 100;
      this.jobState.completedAt = new Date().toISOString();
      this.jobState.lastResult = result;
      this.jobState.lastError = cycleError;
      this.addLog(summaryMsg);

      return result;
    } catch (err: any) {
      console.error('[InputPipeline] Fatal cycle error:', err);
      this.jobState.isRunning = false;
      this.jobState.stage = 'error';
      this.jobState.lastError = err.message;
      this.addLog(`⚠️ Fatal pipeline error: ${err.message}`);
      return {
        success: false,
        timestamp: new Date().toISOString(),
        durationMs: Date.now() - startTime,
        sourcesProcessed: 0,
        totalFetched: 0,
        totalReelsCreated: 0,
        totalUploadedToDrive: 0,
        results: [],
        error: err.message,
      };
    } finally {
      if (folderLockKey) {
        this.activeFolders.delete(folderLockKey);
      } else {
        this.isGlobalRunning = false;
      }
      this.isRunning = this.isGlobalRunning || this.activeFolders.size > 0;
      this.jobState.isRunning = this.isRunning;
      releaseQueue();
    }
  }

  public getStatus(): PipelineJobState {
    return this.getJobState();
  }

  public runFetchRss(options?: InputCronOptions): Promise<InputCronResult> {
    return this.runInputCron(options);
  }

  public runRenderReels(options?: InputCronOptions): Promise<InputCronResult> {
    return this.runInputCron(options);
  }

  public runUploadDrive(options?: InputCronOptions): Promise<InputCronResult> {
    return this.runInputCron(options);
  }

  public runFullPipeline(options?: InputCronOptions): Promise<InputCronResult> {
    return this.runInputCron(options);
  }

  public async testRssSource(url: string): Promise<{
    ok: boolean;
    itemCount: number;
    sample?: ParsedArticle[];
    error?: string;
  }> {
    try {
      const items = await this.parserService.fetchAndParse(url, 5);
      return { ok: true, itemCount: items.length, sample: items.slice(0, 3) };
    } catch (err: any) {
      return { ok: false, itemCount: 0, error: err?.message || String(err) };
    }
  }

  public async retryFailedArticle(
    articleId: string
  ): Promise<{ success: boolean; articleId: string; status?: string; error?: string }> {
    const db = getDatabase();
    const articlesCol = db.collection<NewsArticle>('news_articles');
    const sourcesCol = db.collection<RssSource>('rss_sources');

    let article: NewsArticle | null;
    try {
      article = await articlesCol.findOne({ _id: articleId });
    } catch {
      // articleId not a stored _id value
      article = await articlesCol.findOne({ guid: articleId });
    }
    if (!article) {
      return { success: false, articleId, error: 'Article not found.' };
    }

    let source: RssSource | null = null;
    if (article.sourceId) {
      source = await sourcesCol.findOne({ _id: article.sourceId });
    }

    const isEnglish =
      Boolean(source?.templateId && source.templateId.includes('trendingnews')) ||
      isEnglishText(article.title) ||
      isEnglishText(article.category || '');

    let effectiveCategory =
      article.category || (isEnglish ? 'BREAKING NEWS' : 'বিশেষ খবর');
    if (isEnglish) effectiveCategory = effectiveCategory.toUpperCase();

    const effectiveWebsite = isEnglish
      ? 'https://trendingnews.world'
      : 'https://bdnews.site';
    const targetTheme = source?.reelTheme || config.REEL_DEFAULT_THEME;
    const reelDuration = Math.min(
      5,
      source?.reelDuration ? Math.min(source.reelDuration, 5) : 4.5
    );
    const folderId = article.gdriveFolderId || source?.gdriveFolderId;

    this.addLog(
      `🔁 Retrying reel for "${(article.title || '').substring(0, 45)}..." (Theme: ${targetTheme}, Duration: ${reelDuration}s)...`
    );

    let reelBuffer: Buffer | null = null;
    let retryMeta: ReelRenderMetadata | null = null;
    try {
      reelBuffer = await this.renderReelWithRetry({
        headline: article.title,
        category: effectiveCategory,
        imageUrl: article.imageUrl || undefined,
        sourceUrl: article.link || undefined,
        theme: targetTheme,
        durationSeconds: reelDuration,
        fps: 30,
        aspectRatio: '9:16',
        website: effectiveWebsite,
        isEnglish,
        pageName: source?.name,
        pageId: source?.pageId,
        description: article.description || undefined,
        ttsProviderOrder: this.resolveTtsProviderOrder({
          name: source?.name,
          templateId: source?.templateId,
          isEnglish,
        }),
        onMetadata: (meta) => {
          retryMeta = meta;
        },
      });
    } catch (renderErr: any) {
      const errMsg = renderErr?.message || String(renderErr);
      await articlesCol.updateOne({ _id: article._id }, {
        $set: { status: 'failed', error: `Retry render failed: ${errMsg}`, updatedAt: new Date() },
      });
      return { success: false, articleId, error: `Render failed: ${errMsg}` };
    }

    let gdriveFileId: string | null = article.gdriveFileId || null;
    let uploadOk = false;

    if (reelBuffer && folderId) {
      const hashtags = isEnglish
        ? generateTrendingNewsHashtags({ category: effectiveCategory, headline: article.title })
        : generateViralReelHashtags({ category: effectiveCategory, headline: article.title });
      const cleanHeadline = this.sanitizeFilename(article.title);
      const firstTag = hashtags.split(' ')[0] || '#Shorts';
      const filename = `${cleanHeadline} ${firstTag}.mp4`;

      try {
        const uploadRes = await this.gdriveUploader.uploadVideo({
          folderId,
          videoBuffer: reelBuffer,
          filename,
        });
        if (
          uploadRes.success &&
          !uploadRes.isLocalFallback &&
          uploadRes.fileId &&
          !uploadRes.fileId.startsWith('local_')
        ) {
          gdriveFileId = uploadRes.fileId;
          uploadOk = true;
          this.addLog(`✓ Retry: uploaded to Drive. File ID: ${gdriveFileId}`);
        } else {
          this.addLog(
            `⚠️ Retry: Drive upload failed for "${filename}": ${uploadRes.error || 'local fallback'}`
          );
        }
      } catch (upErr: any) {
        this.addLog(`❌ Retry: Drive upload error: ${upErr?.message || String(upErr)}`);
      }
    }

    const status = (uploadOk ? 'uploaded_to_drive' : 'rendered') as ArticleStatus;
    await articlesCol.updateOne({ _id: article._id }, {
      $set: {
        status,
        category: effectiveCategory,
        gdriveFileId: gdriveFileId,
        gdriveFolderId: folderId || null,
        gdriveUploadStatus: uploadOk ? 'uploaded' : 'failed',
        error: null,
        renderedVideoPath: null,
        reelHook: (retryMeta as ReelRenderMetadata | null)?.hook ?? article.reelHook ?? null,
        hookVariant: (retryMeta as ReelRenderMetadata | null)?.hookVariant ?? article.hookVariant ?? null,
        hookVariants: (retryMeta as ReelRenderMetadata | null)?.hookVariants ?? article.hookVariants ?? [],
        hookIsSpoken: (retryMeta as ReelRenderMetadata | null)?.hookIsSpoken ?? article.hookIsSpoken ?? null,
        reelDurationSec: (retryMeta as ReelRenderMetadata | null)?.durationSeconds ?? article.reelDurationSec ?? null,
        updatedAt: new Date(),
      },
    });

    this.addLog(`✅ Retry complete for "${(article.title || '').substring(0, 45)}..." → ${status}`);
    return { success: true, articleId, status };
  }

  public async renderTestReel(
    articleId: string,
    theme?: string
  ): Promise<{ success: boolean; articleId: string; bytes?: number; error?: string }> {
    try {
      const db = getDatabase();
      const article = await db
        .collection<NewsArticle>('news_articles')
        .findOne({ _id: articleId });
      if (!article) {
        return {
          success: false,
          articleId,
          error: 'Article not found in database. Provide an articleId that exists in news_articles.',
        };
      }
      let source: RssSource | null = null;
      if (article.sourceId) {
        source = await db
          .collection<RssSource>('rss_sources')
          .findOne({ _id: article.sourceId });
      }
      const isEnglish = isEnglishText(article.title) || isEnglishText(article.category || '');

      const buffer = await this.renderReelWithRetry({
        headline: article.title,
        description: article.description || undefined,
        category: article.category,
        imageUrl: article.imageUrl || undefined,
        sourceUrl: article.link || undefined,
        theme: theme || config.REEL_DEFAULT_THEME,
        durationSeconds: 4.5,
        fps: 30,
        aspectRatio: '9:16',
        isEnglish,
        pageName: source?.name,
        pageId: source?.pageId,
        ttsProviderOrder: this.resolveTtsProviderOrder({
          name: source?.name,
          templateId: source?.templateId,
          isEnglish,
        }),
      });
      return { success: true, articleId, bytes: buffer.length };
    } catch (err: any) {
      return {
        success: false,
        articleId,
        error: err?.message || String(err),
      };
    }
  }

  public async fixStagedUploads(
    folderId?: string
  ): Promise<{ fixed: number; failures: number; error?: string }> {
    let fixed = 0;
    const db = getDatabase();
    const articlesCol = db.collection<NewsArticle>('news_articles');
    const staleFilter: Record<string, any> = { gdriveUploadStatus: 'pending' };
    if (folderId) {
      staleFilter.gdriveFolderId = this.gdriveUploader.extractFolderId(folderId) || folderId;
    }
    const staleArticles = await articlesCol.find(staleFilter).toArray();
    let failures = 0;
    for (const article of staleArticles) {
      if (!article.renderedVideoPath || !fs.existsSync(article.renderedVideoPath)) {
        await articlesCol.updateOne({ _id: article._id }, {
          $set: { gdriveUploadStatus: 'failed', updatedAt: new Date() },
        });
        failures++;
        continue;
      }
      try {
        const buffer = await fs.promises.readFile(article.renderedVideoPath);
        const uploadRes = await this.gdriveUploader.uploadVideo({
          folderId:
            (article.gdriveFolderId &&
              this.gdriveUploader.extractFolderId(article.gdriveFolderId)) ||
            config.GDRIVE_FOLDER_ID ||
            '',
          videoBuffer: buffer,
          filename: path.basename(article.renderedVideoPath),
        });
        if (uploadRes.success && uploadRes.fileId) {
          await articlesCol.updateOne({ _id: article._id }, {
            $set: {
              gdriveFileId: uploadRes.fileId,
              gdriveUploadStatus: 'uploaded',
              updatedAt: new Date(),
            },
          });
          fixed++;
        } else {
          await articlesCol.updateOne({ _id: article._id }, {
            $set: { gdriveUploadStatus: 'failed', updatedAt: new Date() },
          });
          failures++;
        }
      } catch {
        await articlesCol.updateOne({ _id: article._id }, {
          $set: { gdriveUploadStatus: 'failed', updatedAt: new Date() },
        });
        failures++;
      }
    }
    return { fixed, failures };
  }
}
