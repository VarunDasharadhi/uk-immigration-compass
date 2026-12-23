import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AskRequest, ModelId } from '../services/news/models.js';
import { ModelError, setAskDirMode } from '../services/news/models.js';
import {
  consumeRateLimitRetryAfterMs,
  processDocuments,
  sinceDate,
} from '../services/news/run.js';
import type { ProcessDeps, RunCounts } from '../services/news/run.js';
import { findSame as defaultFindSame } from '../services/news/same.js';
import {
  fetchUnits as defaultFetchUnits,
  listDocuments as defaultListDocuments,
} from '../services/news/sources.js';
import { writeCard as defaultWriteCard, writerReady as defaultWriterReady } from '../services/news/write.js';
import type { CardStore, NewsState } from '../services/news/types.js';

export interface FillArgs {
  since: string;
  maxUnits: number;
  seed: string;
  askDir: string | null;
  list: boolean;
}

export interface SeedFile {
  cards: CardStore['cards'];
  checkedAt: string;
  state: NewsState;
}

export interface FillRunOptions {
  argv?: string[];
  deps?: Partial<Pick<ProcessDeps, 'listDocuments' | 'fetchUnits'>>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
}

export interface FillRunResult extends RunCounts {
  retries: number;
}

function optionValue(argv: string[], index: number, name: string): { value: string; next: number } {
  const token = argv[index];
  if (token.startsWith(`${name}=`)) {
    return { value: token.slice(name.length + 1), next: index + 1 };
  }
  const value = argv[index + 1];
  if (value === undefined) throw new Error(`${name} needs a value`);
  return { value, next: index + 2 };
}

export function parseArgs(argv: string[], now: Date = new Date()): FillArgs {
  const args: FillArgs = {
    since: sinceDate(now),
    maxUnits: Number.POSITIVE_INFINITY,
    seed: 'data/news-seed.json',
    askDir: null,
    list: false,
  };
  let index = 0;
  while (index < argv.length) {
    const token = argv[index];
    if (token === '--list') {
      args.list = true;
      index += 1;
    } else if (token === '--since' || token.startsWith('--since=')) {
      const parsed = optionValue(argv, index, '--since');
      args.since = parsed.value;
      index = parsed.next;
    } else if (token === '--max-units' || token.startsWith('--max-units=')) {
      const parsed = optionValue(argv, index, '--max-units');
      const value = Number(parsed.value);
      if (!Number.isFinite(value) || value < 0) throw new Error('--max-units must be a number');
      args.maxUnits = value;
      index = parsed.next;
    } else if (token === '--seed' || token.startsWith('--seed=')) {
      const parsed = optionValue(argv, index, '--seed');
      args.seed = parsed.value;
      index = parsed.next;
    } else if (token === '--ask-dir' || token.startsWith('--ask-dir=')) {
      const parsed = optionValue(argv, index, '--ask-dir');
      args.askDir = parsed.value;
      index = parsed.next;
    } else {
      throw new Error(`Unknown argument: ${token}`);
    }
  }
  return args;
}

export function requestHash(
  model: ModelId,
  request: Pick<AskRequest, 'system' | 'user' | 'schema'>
): string {
  const payload = JSON.stringify({
    model,
    system: request.system,
    user: request.user,
    schema: request.schema,
  });
  return createHash('sha256').update(payload).digest('hex').slice(0, 16);
}

export function makeAskDir(
  dir: string
): (model: ModelId, request: AskRequest) => Promise<unknown | null> {
  const directory = path.resolve(dir);
  return async (model: ModelId, request: AskRequest): Promise<unknown | null> => {
    fs.mkdirSync(directory, { recursive: true });
    const hash = requestHash(model, request);
    const resPath = path.join(directory, `${hash}.res.json`);
    if (fs.existsSync(resPath)) {
      const raw = fs.readFileSync(resPath, 'utf8');
      try {
        return JSON.parse(raw);
      } catch {
        throw new ModelError('temporary', 'temporary: bad answer file');
      }
    }
    const reqPath = path.join(directory, `${hash}.req.json`);
    fs.writeFileSync(
      reqPath,
      JSON.stringify(
        {
          model,
          system: request.system,
          user: request.user,
          schema: request.schema,
          effort: request.effort,
        },
        null,
        2
      ),
      'utf8'
    );
    throw new ModelError('temporary', 'temporary: answer missing');
  };
}

function loadSeedFile(filePath: string): SeedFile {
  const raw = fs.readFileSync(filePath, 'utf8');
  const parsed = JSON.parse(raw) as Partial<SeedFile>;
  return {
    cards: Array.isArray(parsed.cards) ? parsed.cards : [],
    checkedAt: typeof parsed.checkedAt === 'string' ? parsed.checkedAt : '',
    state:
      parsed.state &&
      typeof parsed.state === 'object' &&
      parsed.state.units &&
      typeof parsed.state.units === 'object' &&
      parsed.state.docs &&
      typeof parsed.state.docs === 'object'
        ? parsed.state
        : { units: {}, docs: {} },
  };
}

function saveSeedFile(filePath: string, store: CardStore, state: NewsState): void {
  const tempPath = `${filePath}.${process.pid}.tmp`;
  const payload = JSON.stringify(
    { cards: store.cards, checkedAt: store.checkedAt, state },
    null,
    2
  );
  fs.writeFileSync(tempPath, payload, 'utf8');
  fs.renameSync(tempPath, filePath);
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export async function runFillArchive(options: FillRunOptions = {}): Promise<FillRunResult> {
  const now = options.now ?? (() => new Date());
  const args = parseArgs(options.argv ?? process.argv.slice(2), now());
  const sleep = options.sleep ?? defaultSleep;
  const seedPath = path.resolve(process.cwd(), args.seed);
  const listDocuments = options.deps?.listDocuments ?? defaultListDocuments;
  const fetchUnits = options.deps?.fetchUnits ?? defaultFetchUnits;

  if (args.list) {
    const docs = await listDocuments({ since: args.since });
    for (const doc of docs) {
      try {
        const units = await fetchUnits(doc);
        console.log(`${doc.url}\t${doc.title}\t${units.length}`);
      } catch (err) {
        console.log(`${doc.url}\t${doc.title}\t?`);
      }
    }
    return { added: 0, merged: 0, written: 0, held: 0, skipped: null, retries: 0 };
  }

  const seed = loadSeedFile(seedPath);
  const store: CardStore = { cards: seed.cards, checkedAt: seed.checkedAt };
  const state = seed.state;

  const ask = args.askDir ? makeAskDir(args.askDir) : null;
  const deps: ProcessDeps = {
    listDocuments,
    fetchUnits,
    writeCard: units => (ask ? defaultWriteCard(units, ask) : defaultWriteCard(units)),
    findSame: (unit, cards) =>
      ask ? defaultFindSame(unit, cards, ask) : defaultFindSame(unit, cards),
    writerReady: defaultWriterReady,
    now,
  };

  const save = async (nextStore: CardStore, nextState: NewsState): Promise<void> => {
    saveSeedFile(seedPath, nextStore, nextState);
  };

  const total: FillRunResult = {
    added: 0,
    merged: 0,
    written: 0,
    held: 0,
    skipped: null,
    retries: 0,
  };

  if (ask) setAskDirMode(true);
  try {
    while (true) {
      const result = await processDocuments({
        since: args.since,
        store,
        state,
        save,
        deps,
        budget: { deadlineMs: Number.POSITIVE_INFINITY, maxUnits: args.maxUnits },
      });
      total.added += result.added;
      total.merged += result.merged;
      total.written += result.written;
      total.held += result.held;
      total.skipped = result.skipped;

      if (result.skipped === 'rate-limit' && total.retries < 20) {
        const retryAfterMs = consumeRateLimitRetryAfterMs();
        total.retries += 1;
        await sleep(Math.max(retryAfterMs ?? 0, 60_000));
        continue;
      }
      break;
    }
  } finally {
    if (ask) setAskDirMode(false);
  }

  console.log(
    `added=${total.added} merged=${total.merged} written=${total.written} held=${total.held}`
  );
  return total;
}

const invokedDirectly = Boolean(
  process.argv[1] && path.resolve(process.argv[1]).endsWith(path.join('scripts', 'fill-news-archive.ts'))
);

if (invokedDirectly) {
  runFillArchive().catch(err => {
    console.error(err instanceof Error ? err.message : 'Archive fill failed');
    process.exitCode = 1;
  });
}
