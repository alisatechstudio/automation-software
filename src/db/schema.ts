export interface RssSource {
  _id: string; // Source ID (UUID or slug)
  name: string;
  url: string;
  pageId?: string;
  templateId?: string;
  gdriveFolderUrlOrId?: string;
  gdriveFolderId?: string;
  reelTheme?: string;
  reelDuration?: number;
  isActive: boolean;
  lastPolledAt?: Date | null;
  lastReelsCreated?: number;
  lastUploadedToDrive?: number;
  createdAt: Date;
  updatedAt: Date;
}

export type ArticleStatus =
  | 'ingested'
  | 'queued'
  | 'rendering'
  | 'rendered'
  | 'uploaded_to_drive'
  | 'publishing'
  | 'published'
  | 'failed'
  | 'skipped';

export interface NewsArticle {
  _id: string;
  sourceId: string;
  guid: string;
  link: string;
  title: string;
  description?: string;
  category?: string;
  pubDate: Date;
  imageUrl?: string | null;
  status: ArticleStatus;
  gdriveFileId?: string | null;
  gdriveFolderId?: string | null;
  renderedVideoPath?: string | null;
  gdriveUploadStatus?: 'pending' | 'uploaded' | 'failed' | 'skipped';
  fbVideoId?: string | null;
  fbPostId?: string | null;
  /** Hook rendered + spoken in the reel, and the A/B style it came from. */
  reelHook?: string | null;
  hookVariant?: string | null;
  hookVariants?: Array<{ style: string; text: string }>;
  hookIsSpoken?: boolean | null;
  reelDurationSec?: number | null;
  createdAt: Date;
  updatedAt?: Date;
}

// Output-stage channel & log collections
export interface FacebookPage {
  _id: string; // Facebook Page ID
  name: string;
  accessToken: string;
  tokenExpiresAt?: Date | null;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface YouTubeChannel {
  _id: string; // YouTube Channel ID (e.g. UCxxxx)
  title: string;
  customUrl?: string;
  refreshToken: string;
  clientId?: string;
  clientSecret?: string;
  targetPageId?: string;
  autoUpload: boolean;
  isActive: boolean;
  videoCount?: string;
  createdAt?: Date;
  updatedAt: Date;
}

export interface FacebookGroup {
  _id: string;
  name: string;
  categories: string[];
  autoShare: boolean;
  isActive?: boolean;
  pageId?: string;
  accessToken?: string | null;
  delaySeconds?: number;
  totalShares?: number;
  lastSharedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface TelegramChannel {
  _id: string; // Chat ID or Channel ID e.g. -100xxxxxxxx or @channel
  title: string;
  username?: string;
  botToken?: string;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface GroupShareRecord {
  groupId: string;
  groupName: string;
  fbSharePostId?: string;
  status: 'success' | 'failed';
  errorMessage?: string;
  sharedAt: Date;
}

export interface GroupShareLog {
  _id: string;
  groupId: string;
  groupName: string;
  articleId: string;
  articleTitle: string;
  fbPostId: string;
  sharePostId?: string | null;
  status: 'success' | 'failed' | 'dry_run' | 'skipped';
  errorMessage?: string | null;
  durationMs?: number | null;
  createdAt: Date;
}

export interface GDriveReelConfig {
  _id: string;
  name?: string;
  folderUrlOrId: string;
  folderId: string;
  apiKey?: string;
  pageId: string;
  pageName?: string;
  youtubeChannelId?: string;
  autoPostYouTube?: boolean;
  autoPostTikTok?: boolean;
  tiktokAccessToken?: string;
  autoPostTelegram?: boolean;
  telegramChannelId?: string;
  postStory?: boolean;
  shareToGroups?: boolean;
  sourceId?: string;
  isActive: boolean;
  scheduleIntervalHours: number;
  cronExpression?: string;
  category?: string;
  customHashtags?: string;
  captionStrategy: 'viral_hashtags' | 'custom' | 'editorial';
  /**
   * When true (the default), only videos this pipeline rendered may be
   * published. Set false only for channels whose folder holds content the
   * account owns the rights to.
   */
  requireOriginalContent?: boolean;
  /** Adds an "AI-generated" line to the post caption (Meta expects realistic
   *  AI content to be disclosed). */
  aiDisclosure?: boolean;
  customCaption?: string;
  firstCommentText?: string;
  orderStrategy: 'oldest_first' | 'newest_first' | 'alphabetical' | 'random';
  postedVideoIds: string[];
  postedVideoNames: string[];
  lastPostedAt?: Date | null;
  lastPostedFile?: string | null;
  deleteAfterPosting?: boolean;
  deleteAction?: 'trash' | 'permanent';
  createdAt: Date;
  updatedAt: Date;
}

export interface ReelLog {
  _id: string;
  folderId?: string | null;
  articleId?: string | null;
  articleTitle: string;
  pageId: string;
  pageName: string;
  theme?: string;
  fbVideoId: string;
  fbPostId: string;
  fbCommentId?: string | null;
  durationMs?: number | null;
  hookVariant?: string | null;
  reelHook?: string | null;
  reelDurationSec?: number | null;
  status: 'success' | 'failed' | 'dry_run';
  errorMessage?: string | null;
  createdAt: Date;
}

export type ReelGate = 'hook' | 'retention' | 'share' | 'winner' | 'no_data' | 'unknown';

/** Facebook insights snapshot for one published reel, with the funnel gate it
 *  fails at (hook → retention → share) and the hook variant it used. */
export interface ReelMetric {
  _id: string; // fbVideoId
  fbVideoId: string;
  folderId?: string | null;
  fbPostId?: string | null;
  pageId: string;
  pageName?: string;
  articleId?: string | null;
  articleTitle: string;
  hook?: string | null;
  hookVariant?: string | null;
  durationSec?: number | null;
  views: number;
  reach?: number | null;
  avgWatchSec?: number | null;
  watchRatio?: number | null;
  completionRate?: number | null;
  likes: number;
  comments: number;
  shares: number;
  engagement: number;
  engagementRate?: number | null;
  leftSeedPool: boolean;
  gate: ReelGate;
  gateLabel?: string;
  gateAdvice?: string;
  rawMetrics?: Record<string, any>;
  publishedAt?: Date | null;
  fetchedAt: Date;
  error?: string | null;
}

export interface YouTubeUploadLog {
  _id: string;
  folderId?: string | null;
  articleId?: string | null;
  articleTitle: string;
  channelId?: string | null;
  channelTitle?: string | null;
  pageId?: string | null;
  ytVideoId: string;
  ytVideoUrl: string;
  durationMs?: number | null;
  status: 'success' | 'failed' | 'dry_run';
  errorMessage?: string | null;
  createdAt: Date;
}

export interface TikTokUploadLog {
  _id: string;
  folderId?: string | null;
  videoTitle: string;
  channelId?: string;
  channelName?: string;
  gdriveFileId?: string | null;
  publishId?: string | null;
  durationMs?: number | null;
  status: 'success' | 'failed' | 'dry_run';
  errorMessage?: string | null;
  createdAt: Date;
}

export interface TelegramUploadLog {
  _id: string;
  folderId?: string | null;
  videoTitle: string;
  channelId?: string;
  channelName?: string;
  gdriveFileId?: string | null;
  chatId: string;
  messageId?: number | string | null;
  status: 'success' | 'failed' | 'dry_run';
  errorMessage?: string | null;
  createdAt: Date;
}

export interface Setting {
  _id: string;
  value: string;
  description?: string | null;
  updatedAt: Date;
}
