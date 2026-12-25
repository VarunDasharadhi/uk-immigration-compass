import React, { useEffect, useState } from 'react';
import { apiClient } from '../services/apiClient';
import { PetitionItem, PetitionsResult } from '../types';
import { ScrollText, PenTool, AlertCircle } from 'lucide-react';
import { PageHero } from './PageHero';
import { PetitionsArt } from './bandArt';
import { PetitionDetailModal } from './PetitionDetailModal';
import { Reveal } from './Reveal';
import { cacheGet, cacheSet, cacheHas } from '../utils/cache';

// Cards revealed per "Show more" click; the full stored set (up to 100)
// stays reachable without loading anything upfront.
const PETITIONS_PAGE_SIZE = 12;

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

function parseCountDate(date: unknown): { display: string; ms: number } | null {
  if (typeof date !== 'string') return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const ms = Date.UTC(year, month - 1, day);
  const parsed = new Date(ms);
  if (
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() !== month - 1 ||
    parsed.getUTCDate() !== day
  ) {
    return null;
  }
  return { display: `${day} ${MONTH_NAMES[month - 1]} ${year}`, ms };
}

function isMoreThanTwoDaysOld(ms: number): boolean {
  const now = new Date();
  const todayMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return Math.floor((todayMs - ms) / 86400000) > 2;
}

export const PetitionTracker: React.FC = () => {
  const [data, setData] = useState<PetitionsResult | null>(() => cacheGet<PetitionsResult>('petitions') ?? null);
  const [selected, setSelected] = useState<PetitionItem | null>(null);
  const [loading, setLoading] = useState<boolean>(() => !cacheHas('petitions'));
  const [error, setError] = useState<string | null>(null);
  const [visibleCount, setVisibleCount] = useState(PETITIONS_PAGE_SIZE);

  useEffect(() => {
    const load = async () => {
      setError(null);
      try {
        const result = await apiClient.fetchPetitions();
        cacheSet('petitions', result);
        setData(result);
      } catch (e) {
        console.error(e);
        if (!cacheHas('petitions')) {
          setError('Unable to load petitions right now. Please try again later.');
        }
      } finally {
        setLoading(false);
      }
    };
    load();
  }, []);

  const petitions = data?.petitions || [];
  const signatureHistory = data?.signatureHistory || [];
  const lastSnapshot = signatureHistory[signatureHistory.length - 1];
  const countDate = parseCountDate(lastSnapshot?.date);
  const countsAreOld = countDate ? isMoreThanTwoDaysOld(countDate.ms) : false;
  const visiblePetitions = petitions.slice(0, visibleCount);

  const getProgressWidth = (signatures: string | number) => {
    const num = typeof signatures === 'number' ? signatures : parseInt(signatures.replace(/[^0-9]/g, '')) || 0;
    // Cap at 100k for the bar visual
    const percentage = Math.min((num / 100000) * 100, 100);
    // Ensure at least a little bit shows if < 1%
    return Math.max(percentage, 2);
  };

  const formatSignatures = (signatures: string | number) =>
    typeof signatures === 'number' ? signatures.toLocaleString() : signatures;

  return (
    <div>
      <PageHero
        icon={ScrollText}
        title="Active Petitions"
        description="Follow the public's voice on immigration policy, and watch signatures climb toward a Commons debate."
        art={<PetitionsArt />}
        badge={
          <>
            <ScrollText className="w-3.5 h-3.5" />
            Parliament Data
          </>
        }
      />
      <div className="max-w-[1600px] mx-auto p-4 md:p-8">

      {/* Structured Petitions List */}
      <div className="space-y-6">
        {error && (
          <div className="bg-red-50 border border-red-100 p-4 mb-4 text-red-700 rounded-xl flex items-center gap-3 dark:bg-red-950/30 dark:border-red-900/40 dark:text-red-300">
            <AlertCircle className="w-5 h-5 flex-shrink-0" />
            {error}
          </div>
        )}
        <div className="flex flex-col gap-1 sm:flex-row sm:items-center sm:justify-between sm:gap-4 mb-4">
             <h3 className="text-xl font-bold text-slate-900 dark:text-slate-100 flex items-center gap-2">
                <span className="relative flex h-3 w-3">
                    <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-red-400 opacity-75"></span>
                    <span className="relative inline-flex rounded-full h-3 w-3 bg-red-500"></span>
                </span>
                Trending Right Now
            </h3>
            <span className="text-sm text-slate-500 dark:text-slate-400">
              {!countDate
                ? 'From UK Parliament data'
                : countsAreOld
                  ? `UK Parliament data, counted ${countDate.display}, not updated lately`
                  : `UK Parliament data, counted ${countDate.display}`}
            </span>
        </div>

        {loading ? (
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-6">
                {[1,2,3].map(i => (
                    <div key={i} className="h-48 bg-slate-100 rounded-2xl animate-pulse border border-slate-200 dark:bg-slate-800 dark:border-slate-700"></div>
                ))}
            </div>
        ) : petitions.length > 0 ? (
            <>
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-6">
                {visiblePetitions.map((petition, i) => (
                    <Reveal key={petition.id} delay={(i % 3) * 90}>
                    <button
                        type="button"
                        onClick={() => setSelected(petition)}
                        aria-label={`Open details for ${petition.title}`}
                        className="text-left bg-white dark:bg-slate-900 rounded-2xl p-6 border border-slate-200 dark:border-slate-700 shadow-[0_2px_12px_rgba(0,0,0,0.03)] dark:shadow-[0_2px_12px_rgba(0,0,0,0.3)] hover:shadow-[0_8px_24px_rgba(0,0,0,0.06)] dark:hover:shadow-[0_8px_24px_rgba(0,0,0,0.4)] hover:border-blue-200 dark:hover:border-blue-700 transition-all group flex flex-col h-full w-full cursor-pointer">
                        <div className="flex justify-between items-start mb-4">
                            <span className={`px-2.5 py-1 rounded-md text-[10px] font-bold uppercase tracking-wider border
                                ${petition.status.toLowerCase().includes('open') ? 'bg-emerald-50 text-emerald-700 border-emerald-100 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-900/40' :
                                  petition.status.toLowerCase().includes('debate') ? 'bg-purple-50 text-purple-700 border-purple-100 dark:bg-purple-950/40 dark:text-purple-300 dark:border-purple-900/40' :
                                  'bg-slate-50 text-slate-600 border-slate-100 dark:bg-slate-800 dark:text-slate-400 dark:border-slate-700'}`}>
                                {petition.status}
                            </span>
                            <PenTool className="w-4 h-4 text-slate-300 group-hover:text-blue-500 transition-colors dark:text-slate-600 dark:group-hover:text-blue-400" />
                        </div>

                        <h4 className="text-lg font-bold text-slate-900 mb-2 line-clamp-2 leading-tight group-hover:text-blue-700 transition-colors dark:text-slate-100 dark:group-hover:text-blue-400">
                            {petition.title}
                        </h4>
                        <p className="text-slate-500 text-sm leading-relaxed mb-6 flex-grow dark:text-slate-400">
                            {petition.summary}
                        </p>

                        <div className="mt-auto">
                             <div className="flex justify-between items-end mb-2">
                                <div className="flex flex-col">
                                    <span className="text-xs text-slate-400 font-medium uppercase tracking-wide dark:text-slate-500">Signatures</span>
                                    <span className="text-xl font-extrabold text-slate-800 dark:text-slate-100">{formatSignatures(petition.signatures)}</span>
                                </div>
                                <div className="text-right">
                                    <span className="text-[10px] text-slate-400 block dark:text-slate-500">Goal: 100k</span>
                                </div>
                             </div>
                             {/* Progress Bar */}
                             <div className="h-2 w-full bg-slate-100 rounded-full overflow-hidden dark:bg-slate-800">
                                <div
                                    className="h-full bg-blue-600 rounded-full transition-all duration-1000"
                                    style={{ width: `${getProgressWidth(petition.signatures)}%` }}
                                ></div>
                             </div>
                        </div>
                    </button>
                    </Reveal>
                ))}
            </div>
            {petitions.length > visiblePetitions.length && (
                <div className="mt-8 text-center">
                    <p className="text-sm text-slate-500 dark:text-slate-400 mb-4">
                        Showing {visiblePetitions.length} of {petitions.length} tracked petitions
                    </p>
                    <button
                        type="button"
                        onClick={() => setVisibleCount(c => c + PETITIONS_PAGE_SIZE)}
                        className="bg-blue-700 hover:bg-blue-600 text-white font-semibold px-6 py-3.5 rounded-2xl shadow-lg shadow-blue-500/30 transition-all hover:-translate-y-0.5 inline-block"
                    >
                        Show more petitions
                    </button>
                </div>
            )}
            </>
        ) : (
            <div className="prose prose-slate dark:prose-invert max-w-none text-slate-600 bg-white p-8 rounded-2xl shadow-sm border border-slate-200 leading-relaxed dark:text-slate-400 dark:bg-slate-900 dark:border-slate-700">
                 <AlertCircle className="w-8 h-8 text-slate-300 mb-4 dark:text-slate-600" />
                 <p>No trending immigration petitions right now. Check back soon.</p>
            </div>
        )}

        {/* Sources Footer */}
        {data?.sources && data.sources.length > 0 && (
             <div className="flex flex-wrap items-center gap-3 pt-4 border-t border-slate-200/60 dark:border-slate-700/60">
                <span className="text-xs font-bold text-slate-400 uppercase tracking-wider dark:text-slate-500">Sources:</span>
                {data.sources.filter(s => s.web).slice(0, 4).map((s, i) => (
                    <a
                        key={i}
                        href={s.web?.uri}
                        target="_blank"
                        rel="noreferrer"
                        className="text-xs font-medium bg-white text-slate-500 px-3 py-1.5 rounded-lg border border-slate-200 hover:border-blue-300 hover:text-blue-600 transition shadow-sm dark:bg-slate-900 dark:text-slate-400 dark:border-slate-700 dark:hover:border-blue-600 dark:hover:text-blue-400"
                    >
                        {s.web?.title || 'External Link'}
                    </a>
                ))}
            </div>
        )}
      </div>
      </div>
      {selected && (
        <PetitionDetailModal
          petition={selected}
          onClose={() => setSelected(null)}
        />
      )}
    </div>
  );
};