import type { AnalyzerResult } from '../types.js';

export interface CodebaseAnalyzer {
  name: string;
  canAnalyze(rootPath: string): Promise<boolean>;
  analyze(rootPath: string): Promise<AnalyzerResult>;
}
