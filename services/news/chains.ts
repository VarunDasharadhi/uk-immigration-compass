import modelsConfig from '../../data/news-models.json' with { type: 'json' };
import { CLAUDE_MODELS, FREE_MODELS, hasKey } from './models.js';
import type { ModelId } from './models.js';

export const CLAUDE_WRITER_MODEL: ModelId = 'claude-sonnet-5-6';
export const CLAUDE_CHECKER_MODEL: ModelId = 'claude-haiku-5-5';

interface ModelsConfigShape {
  freeWriters?: unknown;
  freeCheckers?: unknown;
  claudeWriter?: unknown;
}

function listedFreeModels(value: unknown): ModelId[] {
  if (!Array.isArray(value)) return [];
  const result: ModelId[] = [];
  for (const entry of value) {
    if (result.length >= 3) break;
    if (typeof entry !== 'string') continue;
    if (!(FREE_MODELS as readonly string[]).includes(entry)) continue;
    result.push(entry as ModelId);
  }
  return result;
}

function config(): ModelsConfigShape {
  return modelsConfig as ModelsConfigShape;
}

export function writerChain(): ModelId[] {
  const raw = config();
  const chain = listedFreeModels(raw.freeWriters).filter(hasKey);
  if (raw.claudeWriter !== false && hasKey(CLAUDE_WRITER_MODEL)) {
    chain.push(CLAUDE_WRITER_MODEL);
  }
  return chain;
}

export function checkerChain(): ModelId[] {
  const raw = config();
  const chain = listedFreeModels(raw.freeCheckers).filter(hasKey);
  if (hasKey(CLAUDE_CHECKER_MODEL)) {
    chain.push(CLAUDE_CHECKER_MODEL);
  }
  return chain;
}

export function isClaudeModel(model: ModelId): boolean {
  return CLAUDE_MODELS.includes(model);
}
