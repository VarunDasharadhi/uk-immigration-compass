import React, { useRef, useState } from 'react';
import { apiClient } from '../services/apiClient';
import { stripMarkdown } from '../utils/text';
import { BookOpen, Wand2, Copy, Check, FileText, Languages, AlertCircle } from 'lucide-react';
import { PageHero } from './PageHero';
import { JargonArt } from './bandArt';
import { Reveal } from './Reveal';

const EXAMPLES = [
  'The applicant was granted limited leave to remain pursuant to paragraph 276B of the Immigration Rules.',
  'Your application has been refused under paragraph 322(5) on the ground of false representation.',
  'The Secretary of State is satisfied that the sponsor is able to maintain the migrant at the appropriate level.',
];

const MAX_CHARACTERS = 8000;
const DISCLAIMER = 'This explains the wording only. It is not legal advice.';
const ADVISER_URL = 'https://www.gov.uk/find-an-immigration-adviser';
const ADVISER_LABEL = 'Find a regulated adviser on GOV.UK';
const PRIVACY_NOTE =
  'Remove your name, reference numbers and address first. The text is sent to Anthropic, an AI company, to write the explanation. We do not store it.';
const TOO_LONG_MESSAGE = 'That is too long. Paste up to 8000 characters at a time.';
const DEFAULT_ERROR = 'Sorry, something went wrong. Please try again.';

export const SimplifierTool: React.FC = () => {
  const [input, setInput] = useState('');
  const [output, setOutput] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [copied, setCopied] = useState(false);
  const requestIdRef = useRef(0);

  const overLimit = input.length > MAX_CHARACTERS;

  const handleSimplify = async () => {
    if (!input.trim() || overLimit) return;
    const requestId = ++requestIdRef.current;
    setLoading(true);
    setOutput('');
    setError('');
    setCopied(false);
    try {
      const result = await apiClient.simplifyText(input);
      if (requestId !== requestIdRef.current) return;
      const simplified = result?.simplified;
      if (typeof simplified !== 'string' || !simplified.trim()) {
        setError(DEFAULT_ERROR);
        return;
      }
      setOutput(stripMarkdown(simplified, { keepListMarkers: true }));
    } catch (e: any) {
      if (requestId !== requestIdRef.current) return;
      setOutput('');
      setError(typeof e?.message === 'string' && e.message.trim() ? e.message : DEFAULT_ERROR);
    } finally {
      if (requestId === requestIdRef.current) setLoading(false);
    }
  };

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(`${output}\n\n${DISCLAIMER}`);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard access can be refused; the answer stays on screen.
    }
  };

  return (
    <div>
      <PageHero
        icon={BookOpen}
        title="Legal Jargon Buster"
        description="Received a confusing Home Office letter, or stuck on a clause you can't unpick? Paste it below and we'll turn the legalese into plain, human English."
        art={<JargonArt />}
      />

      <div className="max-w-3xl mx-auto p-4 md:p-8">
      <Reveal>
        <div className="bg-white dark:bg-slate-900 rounded-3xl shadow-xl shadow-slate-200/50 dark:shadow-black/30 border border-slate-200 dark:border-slate-700 overflow-hidden">
          {/* Official text */}
          <div className="p-6 md:p-8">
            <div className="flex items-center justify-between mb-3">
              <label
                htmlFor="jargon-input"
                className="text-xs font-bold uppercase tracking-wider text-slate-400 dark:text-slate-500 flex items-center gap-2"
              >
                <FileText className="w-4 h-4" /> Official text
              </label>
              <span className="text-xs font-medium text-slate-400 dark:text-slate-500">
                {input.length} of {MAX_CHARACTERS} characters
              </span>
            </div>
            <textarea
              id="jargon-input"
              className="w-full h-40 md:h-48 p-4 rounded-2xl border border-slate-200 bg-slate-50 text-slate-700 placeholder:text-slate-400 resize-none focus:outline-none focus:ring-2 focus:ring-blue-100 focus:border-blue-400 dark:bg-slate-800 dark:border-slate-700 dark:text-slate-200 dark:placeholder:text-slate-500 dark:focus:ring-blue-900/40 dark:focus:border-blue-500 transition-all text-base leading-relaxed"
              placeholder="Paste text like: 'The leave to remain is granted pursuant to paragraph 276B of the Immigration Rules...'"
              value={input}
              onChange={(e) => setInput(e.target.value)}
            />
            <p className="mt-2 text-xs text-slate-400 dark:text-slate-500">
              {PRIVACY_NOTE}
            </p>
            <div className="flex flex-wrap items-center gap-2 mt-3">
              <span className="text-xs text-slate-400 dark:text-slate-500">Try one:</span>
              {EXAMPLES.map((ex, i) => (
                <button
                  key={i}
                  type="button"
                  onClick={() => setInput(ex)}
                  className="text-xs font-medium text-blue-700 dark:text-blue-400 bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 rounded-full px-3 py-1 hover:border-slate-400 dark:hover:border-slate-600 transition-colors"
                >
                  Example {i + 1}
                </button>
              ))}
            </div>
            {overLimit && (
              <p className="mt-2 text-xs font-medium text-red-600 dark:text-red-400">
                {TOO_LONG_MESSAGE}
              </p>
            )}
            <button
              onClick={handleSimplify}
              disabled={loading || !input.trim() || overLimit}
              className="mt-4 w-full py-4 bg-blue-700 hover:bg-blue-600 disabled:bg-slate-300 dark:disabled:bg-slate-700 text-white font-bold rounded-2xl transition-all shadow-lg shadow-blue-500/30 flex items-center justify-center gap-2"
            >
              {loading ? (
                <>
                  <Wand2 className="w-5 h-5 animate-spin" /> Translating…
                </>
              ) : (
                <>
                  <Wand2 className="w-5 h-5" /> Translate to Plain English
                </>
              )}
            </button>
          </div>

          {/* Plain English result */}
          <div className="border-t border-slate-100 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/40 p-6 md:p-8">
            <div className="flex items-center justify-between mb-4">
              <label className="text-xs font-bold uppercase tracking-wider text-blue-700 dark:text-blue-400 flex items-center gap-2">
                <Languages className="w-4 h-4" /> Plain English
              </label>
              {output && !error && (
                <button
                  onClick={handleCopy}
                  className="text-xs font-semibold text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-white flex items-center gap-1.5 transition-colors"
                >
                  {copied ? <Check className="w-4 h-4 text-emerald-500" /> : <Copy className="w-4 h-4" />}
                  {copied ? 'Copied' : 'Copy'}
                </button>
              )}
            </div>

            {error ? (
              <div>
                <div className="flex items-start gap-2 text-red-600 dark:text-red-400 text-sm font-medium">
                  <AlertCircle className="w-4 h-4 flex-shrink-0 mt-0.5" />
                  <span>{error}</span>
                </div>
                <p className="mt-3 text-xs text-slate-500 dark:text-slate-400">
                  <a
                    href={ADVISER_URL}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="font-semibold text-blue-700 dark:text-blue-400 hover:underline"
                  >
                    {ADVISER_LABEL}
                  </a>
                </p>
              </div>
            ) : output ? (
              <div>
                <p className="text-slate-800 dark:text-slate-100 text-lg leading-relaxed whitespace-pre-line">{output}</p>
                <p className="mt-4 text-xs text-slate-500 dark:text-slate-400">
                  {DISCLAIMER}{' '}
                  <a
                    href={ADVISER_URL}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="font-semibold text-blue-700 dark:text-blue-400 hover:underline"
                  >
                    {ADVISER_LABEL}
                  </a>
                </p>
              </div>
            ) : (
              <div className="min-h-[7rem] flex flex-col items-center justify-center text-slate-400 dark:text-slate-600 gap-2">
                <Languages className="w-8 h-8" />
                <p className="text-sm">Your plain-English version will appear here…</p>
              </div>
            )}
          </div>
        </div>
      </Reveal>
      </div>
    </div>
  );
};
