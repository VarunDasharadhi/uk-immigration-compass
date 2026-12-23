/** @jest-environment node */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { CHECK_PROMPT, DRAFT_PROMPT, OMIT_PROMPT } from '../services/news/prompts.js';
import { runFillArchive } from './fill-news-archive.js';
import type { ChangeUnit, OfficialDoc } from '../services/news/types.js';

const originalEnv = { ...process.env };
const originalFetch = global.fetch;

afterEach(() => {
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) delete process.env[key];
  }
  for (const [key, value] of Object.entries(originalEnv)) {
    process.env[key] = value;
  }
  global.fetch = originalFetch;
  jest.restoreAllMocks();
});

test('test_12_archive_script_ask_dir_writes_requests_without_network_and_finishes_without_duplicates', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fill-news-'));
  try {
    const seedPath = path.join(dir, 'seed.json');
    const askDir = path.join(dir, 'asks');
    fs.writeFileSync(
      seedPath,
      JSON.stringify({ cards: [], checkedAt: '', state: { units: {}, docs: {} } }),
      'utf8'
    );
    const doc: OfficialDoc = {
      url: 'https://www.gov.uk/government/news/example',
      title: 'Example change',
      description: 'Official description.',
      kind: 'news',
      published: '2026-12-20',
      updatedAt: '2026-12-20T00:00:00.000Z',
    };
    const text = 'The fee changes for all applicants from 1 May 2027.';
    const unit: ChangeUnit = {
      key: `${doc.url}#example-change`,
      docUrl: doc.url,
      url: doc.url,
      docTitle: doc.title,
      kind: doc.kind,
      published: doc.published,
      updatedAt: doc.updatedAt,
      heading: doc.title,
      description: doc.description,
      text,
      startText: '',
      ruleDates: [],
    };
    const listDocuments = jest.fn(async () => [doc]);
    const fetchUnits = jest.fn(async () => [unit]);
    const fetchSpy = jest.fn();
    global.fetch = fetchSpy as unknown as typeof fetch;
    delete process.env.ANTHROPIC_API_KEY;
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    const sleep = jest.fn(async () => {});
    const argv = ['--seed', seedPath, '--ask-dir', askDir, '--since', '2025-01-01'];

    await runFillArchive({ argv, deps: { listDocuments, fetchUnits }, sleep });
    expect(fetchSpy).not.toHaveBeenCalled();
    const firstRequests = fs
      .readdirSync(askDir)
      .filter(name => name.endsWith('.req.json'));
    expect(firstRequests.length).toBe(1);
    expect(JSON.parse(fs.readFileSync(path.join(askDir, firstRequests[0]), 'utf8'))).toMatchObject({
      model: 'claude-sonnet-5-6',
      system: DRAFT_PROMPT,
    });

    const draftReply = {
      headline: {
        text: 'The fee changes for applicants.',
        quote: 'The fee changes for all applicants from 1 May 2027.',
      },
      what_changes: [
        {
          text: 'The fee changes for all applicants.',
          quote: 'The fee changes for all applicants from 1 May 2027.',
        },
      ],
      who_is_affected: [],
      dates: [],
      category: 'General',
    };

    for (let pass = 0; pass < 5; pass += 1) {
      const requestNames = fs
        .readdirSync(askDir)
        .filter(name => name.endsWith('.req.json'));
      for (const name of requestNames) {
        const reqPath = path.join(askDir, name);
        const resPath = reqPath.replace(/\.req\.json$/, '.res.json');
        if (fs.existsSync(resPath)) continue;
        const request = JSON.parse(fs.readFileSync(reqPath, 'utf8'));
        let reply: unknown;
        if (request.system === DRAFT_PROMPT) {
          reply = draftReply;
        } else if (request.system === OMIT_PROMPT) {
          reply = { missing: [] };
        } else if (request.system === CHECK_PROMPT) {
          const ids = [...String(request.user).matchAll(/^(l\d+):/gm)].map(match => match[1]);
          reply = {
            lines: ids.map(id => ({
              id,
              group: 'all applicants',
              conditions: 'none',
              status: 'starts later',
              verdict: 'ok',
            })),
          };
        } else {
          throw new Error('Unexpected request system');
        }
        fs.writeFileSync(resPath, JSON.stringify(reply), 'utf8');
      }
      await runFillArchive({ argv, deps: { listDocuments, fetchUnits }, sleep });
      const saved = JSON.parse(fs.readFileSync(seedPath, 'utf8'));
      if (saved.cards.length > 0 && saved.cards[0].writer) break;
    }

    const saved = JSON.parse(fs.readFileSync(seedPath, 'utf8'));
    expect(saved.cards).toHaveLength(1);
    expect(saved.cards[0].writer).toBe('claude-sonnet-5-6');
    expect(saved.cards[0].whatChanges.length).toBeGreaterThan(0);
    expect(saved.cards[0].sources).toHaveLength(1);
    expect(saved.state.units[unit.key].state).toBe('done');
    expect(fetchSpy).not.toHaveBeenCalled();

    await runFillArchive({ argv, deps: { listDocuments, fetchUnits }, sleep });
    const again = JSON.parse(fs.readFileSync(seedPath, 'utf8'));
    expect(again.cards).toHaveLength(1);
    expect(fetchSpy).not.toHaveBeenCalled();
    for (const call of logSpy.mock.calls) {
      expect(String(call[0])).toMatch(/^added=\d+ merged=\d+ written=\d+ held=\d+$/);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
