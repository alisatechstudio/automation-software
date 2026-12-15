export interface SynthesisOptions {
  voice?: string;
  speed?: number;
  isEnglish?: boolean;
  rate?: string;
  pitch?: string;
  volume?: string;
  provider?: 'gemini' | 'freellmapi' | 'elevenlabs' | 'cartesia' | 'sapielab' | 'openai' | 'openrouter' | 'murf' | 'easyvoice' | 'edgetts' | 'auto';
  /** Comma-separated provider order override for this synthesis request. */
  providerOrder?: string;
}

export interface WordTiming {
  word: string;
  startSec: number;
  endSec: number;
}

export interface TtsSynthesisResult {
  audio: Buffer;
  provider: string;
  wordTimings?: WordTiming[];
}

export interface TtsConnectionStatus {
  available: boolean;
  activeProvider: string;
  voice?: string;
  message: string;
}
