import React, { useState, useEffect, useMemo, useRef } from 'react';
import { legalName } from '../utils/legalName';
import { pageview, track } from '@vercel/analytics';
import { apiClient } from '../services/apiClient';
import { SponsorCheckResult, SponsorMovements } from '../types';
import { Search, Building2, AlertTriangle, CheckCircle, XCircle, ShieldAlert, Loader2, RefreshCcw, AlertCircle, Clock, ChevronRight, ExternalLink, ListFilter, ArrowLeft } from 'lucide-react';
import { Reveal } from './Reveal';
import { PageHero } from './PageHero';
import { prefetchSponsorDirectory } from './SponsorDirectory';
import { SponsorsArt } from './bandArt';
import { cacheGet, cacheSet, cacheHas, cacheAgeMs } from '../utils/cache';
import { buildCompanyDetailsLinks, buildOpenRolesLinks } from '../utils/companyLinks';
import { CompanyLookupResult } from '../types';
import { SponsorDirectory } from './SponsorDirectory';

function formatMovementDate(date: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!match) return date;
  const d = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
}

// The register holds several sponsors that fit the search and the server will not
// guess between them. It answers "Not Found" with this note, and answers cached
// before this page changed carry the same note, so the text is what to go by.
const UNSURE_NOTE_START = 'We are not sure which company is meant';

function unsureMessage(result: SponsorCheckResult | null): string | null {
  if (!result || result.status !== 'Not Found' || !result.candidates?.length) return null;
  if (!result.notes?.startsWith(UNSURE_NOTE_START)) return null;
  const names = new Set(result.candidates.map(c => c.name.trim().toLowerCase()));
  return names.size === 1
    ? 'Several sponsors have this name. Choose the town.'
    : 'Several sponsors have very similar names. Choose the one you meant.';
}

// Our history starts on 8 February 2022, and some later entries were first seen
// without a grant event. Those dates say "listed by then", not "granted then".
const isFirstSeen = (details: string | undefined) => Boolean(details?.startsWith('First observed'));

export const SponsorChecker: React.FC = () => {
  // The view lives in the URL hash (#/sponsors/browse) so a refresh keeps it.
  const [view, setView] = useState<'check' | 'browse'>(() =>
    window.location.hash.includes('#/sponsors/browse') ? 'browse' : 'check'
  );
  const switchView = (next: 'check' | 'browse') => {
    setView(next);
    const hash = next === 'browse' ? '#/sponsors/browse' : '#/sponsors';
    if (window.location.hash !== hash) {
      window.history.replaceState(null, '', `${window.location.pathname}${hash}`);
    }
  };

  // Tab entry pageviews come from App; report only the internal check/browse
  // switches here so each page look is counted exactly once.
  const reportedView = useRef(true);
  useEffect(() => {
    if (reportedView.current) {
      reportedView.current = false;
      return;
    }
    const route = view === 'browse' ? '/sponsors/browse' : '/sponsors/check';
    pageview({ route, path: route });
  }, [view]);

  // True while the current check result was opened from the directory list:
  // the list stays mounted (hidden) so going back restores it exactly.
  const [fromDirectory, setFromDirectory] = useState(false);
  const directoryScrollY = useRef(0);
  const [searchTerm, setSearchTerm] = useState('');
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<SponsorCheckResult | null>(null);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [movements, setMovements] = useState<SponsorMovements | null>(() => cacheGet<SponsorMovements>('sponsors:changes') ?? null);
  const [changesLoading, setChangesLoading] = useState(() => !cacheHas('sponsors:changes'));
  const [companyLookup, setCompanyLookup] = useState<CompanyLookupResult | null>(null);
  const [companyLookupLoading, setCompanyLookupLoading] = useState(false);

  const unsure = unsureMessage(result);
  const isConfirmedResult = result?.status === 'Licensed' || result?.status === 'Revoked';

  useEffect(() => {
    // Warm the sponsor directory cache in the background so opening
    // Browse Sponsors renders instantly instead of waiting on a fetch.
    prefetchSponsorDirectory();
    const cached = cacheGet<SponsorMovements>('sponsors:changes');
    if (cached) {
      setMovements(cached);
      setChangesLoading(false);
    } else {
      setChangesLoading(true);
    }
    let cancelled = false;
    const loadChanges = async () => {
      try {
        const data = await apiClient.fetchSponsorChanges();
        if (cancelled) return;
        cacheSet('sponsors:changes', data);
        setMovements(data);
      } catch (err) {
        console.error('Error loading sponsor changes:', err);
      } finally {
        if (!cancelled) setChangesLoading(false);
      }
    };
    // Always refresh in the background, even when a cached copy was shown.
    loadChanges();
    const onVisibility = () => {
      if (document.visibilityState !== 'visible') return;
      if (cacheAgeMs('sponsors:changes') > 5 * 60 * 1000) loadChanges();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);

  useEffect(() => {
    if (!isConfirmedResult) {
      setCompanyLookup(null);
      setCompanyLookupLoading(false);
      return;
    }
    let cancelled = false;
    setCompanyLookup(null);
    setCompanyLookupLoading(true);
    apiClient.lookupCompany(result!.companyName)
      .then((data) => {
        if (cancelled) return;
        // A name with no company form can belong to several bodies, so the Companies House
        // match only counts when its address is in the register's town.
        const town = result!.town.trim().toLowerCase();
        const sameBody =
          legalName(result!.companyName).form !== '' ||
          (town !== '' && (data?.registeredOfficeAddress ?? '').toLowerCase().includes(town));
        setCompanyLookup(sameBody ? data : null);
      })
      .catch(() => { if (!cancelled) setCompanyLookup(null); })
      .finally(() => { if (!cancelled) setCompanyLookupLoading(false); });
    return () => { cancelled = true; };
  }, [result, isConfirmedResult]);

  const companyDetailsLinks = useMemo(() => {
    if (!isConfirmedResult) return [];
    const links = buildCompanyDetailsLinks(result!.companyName);
    if (!companyLookup?.companiesHouseUrl) return links;
    return links.map(link =>
      link.label === 'GOV.UK' ? { ...link, url: companyLookup.companiesHouseUrl! } : link
    );
  }, [result, isConfirmedResult, companyLookup]);

  const openRolesLinks = useMemo(() => {
    if (!isConfirmedResult) return [];
    return buildOpenRolesLinks(result!.companyName);
  }, [result, isConfirmedResult]);

  const runSearch = async (name: string, town?: string) => {
    if (!name.trim()) return;

    setLoading(true);
    setResult(null);
    setSearchError(null);

    try {
      const data = (town
        ? await apiClient.checkSponsor(name, town)
        : await apiClient.checkSponsor(name)) as SponsorCheckResult;
      setResult(data);
      // Demand signal: a completed licence check, with what it found.
      track('sponsor_check', { found: String(data.status) });
    } catch (err) {
      console.error(err);
      setSearchError("Couldn't check that company. Please try again.");
    } finally {
      setLoading(false);
    }
  };

  const handleSearch = (e: React.FormEvent) => {
    e.preventDefault();
    runSearch(searchTerm);
  };

  const handleCandidateSelect = (candidateName: string, town?: string) => {
    setSearchTerm(candidateName);
    runSearch(candidateName, town);
  };

  const handleDirectorySelect = (companyName: string, town?: string) => {
    directoryScrollY.current = window.scrollY;
    setFromDirectory(true);
    setView('check');
    setSearchTerm(companyName);
    runSearch(companyName, town);
    window.scrollTo(0, 0);
  };

  const handleBackToDirectory = () => {
    setFromDirectory(false);
    switchView('browse');
    // The list re-renders with its filters and loaded pages intact; put the
    // user back on the card they left, after React commits the layout.
    requestAnimationFrame(() => window.scrollTo(0, directoryScrollY.current));
  };

  const candidateList = result?.candidates?.length ? (
    <div className="space-y-2">
      {result!.candidates!.map((candidate, i) => (
        <button
          key={i}
          type="button"
          onClick={() => handleCandidateSelect(candidate.name, candidate.town)}
          className="w-full text-left p-4 rounded-xl border border-slate-200 bg-slate-50 hover:bg-blue-50 hover:border-blue-200 transition-colors flex items-center justify-between gap-4 dark:border-slate-700 dark:bg-slate-800 dark:hover:bg-blue-950/30 dark:hover:border-blue-700"
        >
          <div>
            <span className="font-semibold text-slate-900 dark:text-slate-100 block">{candidate.name}</span>
            <span className="text-xs text-slate-500 dark:text-slate-400">{candidate.town} · {candidate.route}</span>
          </div>
          <div className="flex items-center gap-2 flex-shrink-0">
            <span className={`text-[10px] font-bold uppercase tracking-wider px-2 py-1 rounded-full ${candidate.status === 'Revoked' ? 'bg-red-50 text-red-600 dark:bg-red-950/40 dark:text-red-300' : 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300'}`}>
              {candidate.status}
            </span>
            <ChevronRight className="w-4 h-4 text-slate-400 dark:text-slate-500" />
          </div>
        </button>
      ))}
    </div>
  ) : null;

  return (
    <div>
      <PageHero
        icon={Building2}
        title="Sponsor Checker & Updates"
        description="Check whether an employer holds a valid UK sponsor licence, and keep up with the latest register changes."
        art={<SponsorsArt />}
      >
      {/* Check / Browse toggle */}
      <div className="flex justify-center">
        <div role="tablist" className="inline-flex p-1 rounded-xl bg-white/10 ring-1 ring-white/15 gap-1">
          <button
            type="button"
            role="tab"
            aria-selected={view === 'check'}
            onClick={() => switchView('check')}
            className={`flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-semibold transition-colors ${
              view === 'check'
                ? 'bg-blue-700 text-white shadow-sm'
                : 'text-slate-300 hover:text-white'
            }`}
          >
            <Search className="w-4 h-4" />
            Check a Company
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={view === 'browse'}
            onClick={() => switchView('browse')}
            className={`flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-semibold transition-colors ${
              view === 'browse'
                ? 'bg-blue-700 text-white shadow-sm'
                : 'text-slate-300 hover:text-white'
            }`}
          >
            <ListFilter className="w-4 h-4" />
            Browse Sponsors
          </button>
        </div>
      </div>
      </PageHero>

      <div className="max-w-[1600px] mx-auto p-4 md:p-8">
      {/* The directory stays mounted while a sponsor from the list is being
          checked (hidden), so Back restores the filters, loaded pages and
          scroll position instead of starting over. */}
      {(view === 'browse' || fromDirectory) && (
        <div className={view === 'browse' ? '' : 'hidden'}>
          <SponsorDirectory onSelectCompany={handleDirectorySelect} />
        </div>
      )}

      {view === 'check' && (
      <>
      {fromDirectory && (
        <button
          type="button"
          onClick={handleBackToDirectory}
          className="mb-6 inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-white border border-slate-200 font-semibold text-sm text-slate-700 hover:border-blue-300 hover:text-blue-700 transition-colors shadow-sm dark:bg-slate-900 dark:border-slate-700 dark:text-slate-300 dark:hover:border-blue-700 dark:hover:text-blue-400"
        >
          <ArrowLeft className="w-4 h-4" />
          Back to sponsor list
        </button>
      )}
      <div className="grid lg:grid-cols-3 gap-8 items-start">
        {/* Left Column: Search & Result */}
        <div className="lg:col-span-2 space-y-8">
          {/* Search Card */}
          <Reveal>
          <div className="bg-white dark:bg-slate-900 rounded-3xl p-8 border border-slate-200 dark:border-slate-700 shadow-sm dark:shadow-black/30">
            <h3 className="text-xl font-bold text-slate-900 dark:text-slate-100 mb-6 flex items-center gap-2">
              <Search className="w-5 h-5 text-blue-500 dark:text-blue-400" />
              Check an Employer
            </h3>
            <form onSubmit={handleSearch} className="space-y-4">
              <div className="space-y-2">
                <label className="text-xs font-bold uppercase tracking-wider text-slate-400 dark:text-slate-500">Company Name</label>
                <input
                  type="text"
                  className="w-full p-4 bg-slate-50 rounded-xl border border-slate-200 focus:outline-none focus:ring-2 focus:ring-blue-100 focus:border-blue-400 transition-all font-medium text-slate-800 dark:bg-slate-800 dark:border-slate-700 dark:text-slate-100 dark:focus:ring-blue-900/40 dark:focus:border-blue-500"
                  placeholder="e.g. Acme Solutions Ltd"
                  value={searchTerm}
                  onChange={(e) => setSearchTerm(e.target.value)}
                />
              </div>
              <button
                type="submit"
                disabled={loading || !searchTerm}
                className="w-full py-4 bg-blue-700 hover:bg-blue-600 disabled:from-slate-300 disabled:to-slate-300 disabled:cursor-not-allowed text-white font-bold rounded-xl transition-all shadow-lg shadow-blue-500/30 dark:disabled:from-slate-700 dark:disabled:to-slate-700 flex items-center justify-center gap-2"
              >
                {loading ? <Loader2 className="w-5 h-5 animate-spin" /> : 'Verify Licence Status'}
              </button>
              {searchError && (
                <div className="flex items-center gap-2 text-red-600 dark:text-red-400 text-sm font-medium mt-2">
                  <AlertCircle className="w-4 h-4 flex-shrink-0" />
                  {searchError}
                </div>
              )}
            </form>
          </div>
          </Reveal>

          {/* Result Display */}
          {result && (
            <Reveal>
            <div className="bg-white dark:bg-slate-900 rounded-3xl overflow-hidden border border-slate-200 dark:border-slate-700 shadow-lg dark:shadow-black/40">
              {/* Status Banner */}
              <div className="p-8 pb-4 text-center">
                <h3 className="text-2xl font-bold text-slate-900 dark:text-slate-100 mb-6">{unsure ? result.companyName : `${result.companyName} (${result.town})`}</h3>

                {result.status === 'Licensed' ? (
                  <div className="flex items-center justify-center gap-2 p-4 bg-emerald-50 text-emerald-700 rounded-xl border border-emerald-100 font-bold dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-900/40">
                    <CheckCircle className="w-5 h-5" />
                    <span>Active Sponsor Licence</span>
                  </div>
                ) : unsure ? (
                  <div className="flex items-center justify-center gap-2 p-4 bg-amber-50 text-amber-700 rounded-xl border border-amber-100 font-bold dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-900/40">
                    <AlertTriangle className="w-5 h-5 flex-shrink-0" />
                    <span>{unsure}</span>
                  </div>
                ) : result.status === 'Unknown' ? (
                  <div className="flex items-center justify-center gap-2 p-4 bg-amber-50 text-amber-700 rounded-xl border border-amber-100 font-bold dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-900/40">
                    <AlertTriangle className="w-5 h-5" />
                    <span>{result.notes || 'Status Unknown'}</span>
                  </div>
                ) : (
                  <div className="flex items-center justify-center gap-2 p-4 bg-red-50 text-red-600 rounded-xl border border-red-100 font-bold dark:bg-red-950/40 dark:text-red-300 dark:border-red-900/40">
                    <XCircle className="w-5 h-5" />
                    <span>Licence status: {result.status}</span>
                  </div>
                )}
              </div>

              {unsure ? (
                <div className="p-8 pt-0">{candidateList}</div>
              ) : (
              <div className="p-8 pt-4">
                {/* Status Row — company name is already shown in the heading
                    above, so this only needs to add Location and Rating. */}
                <div className="grid grid-cols-1 md:grid-cols-2 gap-0 border border-slate-200 dark:border-slate-700 rounded-xl overflow-hidden mb-8">
                  <div className="p-4 bg-slate-50 border-b md:border-b-0 md:border-r border-slate-200 dark:bg-slate-800 dark:border-slate-700">
                    <span className="text-xs text-slate-500 dark:text-slate-400 uppercase tracking-wider block mb-1">Location</span>
                    {/* The town is already in the heading above, so this
                        swaps in the full registered office address from
                        Companies House once resolved, rather than repeating
                        the same town twice. */}
                    <span className="font-semibold text-slate-900 dark:text-slate-100">
                      {companyLookup?.registeredOfficeAddress || result.town}
                    </span>
                  </div>
                  <div className="p-4 bg-slate-50 dark:bg-slate-800">
                    <span className="text-xs text-slate-500 dark:text-slate-400 uppercase tracking-wider block mb-1">Rating</span>
                    <span className="font-semibold text-slate-900 dark:text-slate-100">{result.rating}</span>
                  </div>
                </div>

                {/* Details row */}
                <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mb-8">
                  <div className="p-4 rounded-xl border border-slate-200 bg-slate-50 dark:border-slate-700 dark:bg-slate-800">
                    <span className="text-xs text-slate-500 dark:text-slate-400 uppercase tracking-wider block mb-1">Sponsor Type</span>
                    <span className="font-semibold text-slate-900 dark:text-slate-100 text-sm">{result.sponsorType || 'Unknown'}</span>
                  </div>
                  <div className="p-4 rounded-xl border border-slate-200 bg-slate-50 dark:border-slate-700 dark:bg-slate-800">
                    <span className="text-xs text-slate-500 dark:text-slate-400 uppercase tracking-wider block mb-1">{isFirstSeen(result.history?.find(h => h.date === result.dateGranted && h.status !== 'Revoked')?.details) ? 'On the register since at least' : 'Date Granted'}</span>
                    <span className="font-semibold text-slate-900 dark:text-slate-100 text-sm">{result.dateGranted || 'Unknown'}</span>
                  </div>
                  <div className="p-4 rounded-xl border border-slate-200 bg-slate-50 dark:border-slate-700 dark:bg-slate-800">
                    <span className="text-xs text-slate-500 dark:text-slate-400 uppercase tracking-wider block mb-1">Routes</span>
                    {result.routes?.length ? (
                      <ul className="list-disc pl-4 space-y-0.5 font-semibold text-slate-900 dark:text-slate-100 text-sm">
                        {result.routes.map((route) => (
                          <li key={route}>{route}</li>
                        ))}
                      </ul>
                    ) : (
                      <span className="font-semibold text-slate-900 dark:text-slate-100 text-sm">Unknown</span>
                    )}
                  </div>
                </div>

                {/* Nature of Business — Companies House allows up to 4 SIC
                    codes per company, so this renders every one it resolved,
                    not just the primary code. */}
                <div className="mb-8">
                  <h4 className="text-sm font-bold text-slate-900 dark:text-slate-100 mb-3">Nature of business</h4>
                  <div className="p-4 rounded-xl border border-slate-200 bg-white text-slate-600 text-sm font-medium dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300">
                    {companyLookupLoading && !companyLookup ? (
                      <span className="inline-block h-4 w-40 bg-slate-200 dark:bg-slate-700 rounded animate-pulse" />
                    ) : companyLookup?.natureOfBusiness?.length ? (
                      <ul className="list-disc pl-4 space-y-1">
                        {companyLookup.natureOfBusiness.map((line) => (
                          <li key={line}>{line}</li>
                        ))}
                      </ul>
                    ) : (
                      result.natureOfBusiness || 'Information unavailable'
                    )}
                  </div>
                </div>

                {/* Find out more — constructed search links, not guessed exact
                    URLs; the Companies House entry swaps in a real profile
                    link once /api/company-lookup resolves a confident match.
                    Only for confirmed results, not the Not Found / candidate-picker state. */}
                {isConfirmedResult && (
                  <div className="mb-8">
                    <h4 className="text-sm font-bold text-slate-900 dark:text-slate-100 mb-4 flex items-center gap-2">
                      <ExternalLink className="w-4 h-4 text-blue-500 dark:text-blue-400" />
                      Find out more
                    </h4>
                    <div className="space-y-4">
                      <div>
                        <span className="text-xs text-slate-500 dark:text-slate-400 uppercase tracking-wider block mb-2">Company</span>
                        <div className="flex flex-wrap gap-2">
                          {companyDetailsLinks.map((link) => (
                            <a
                              key={link.label}
                              href={link.url}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="px-3 py-1.5 rounded-full border border-slate-200 bg-slate-50 text-sm font-medium text-slate-700 hover:bg-blue-50 hover:border-blue-200 hover:text-blue-700 transition-colors dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-blue-950/30 dark:hover:border-blue-700 dark:hover:text-blue-300"
                            >
                              {link.label}
                            </a>
                          ))}
                        </div>
                      </div>
                      <div>
                        <span className="text-xs text-slate-500 dark:text-slate-400 uppercase tracking-wider block mb-2">Open roles</span>
                        <div className="flex flex-wrap gap-2">
                          {openRolesLinks.map((link) => (
                            <a
                              key={link.label}
                              href={link.url}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="px-3 py-1.5 rounded-full border border-slate-200 bg-slate-50 text-sm font-medium text-slate-700 hover:bg-blue-50 hover:border-blue-200 hover:text-blue-700 transition-colors dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-blue-950/30 dark:hover:border-blue-700 dark:hover:text-blue-300"
                            >
                              {link.label}
                            </a>
                          ))}
                        </div>
                      </div>
                    </div>
                  </div>
                )}

                {/* Licence History */}
                {result.history && result.history.length > 0 && (
                  <div className="mb-8">
                    <h4 className="text-sm font-bold text-slate-900 dark:text-slate-100 mb-4 flex items-center gap-2">
                      <Clock className="w-4 h-4 text-blue-500 dark:text-blue-400" />
                      Licence History
                    </h4>
                    <div className="relative pl-4 border-l-2 border-slate-200 dark:border-slate-700 space-y-4">
                      {result.history.map((event, i) => {
                        const isGranted = /granted|licensed|added/i.test(event.status);
                        const isRevoked = /revoked|suspended|enforcement/i.test(event.status);
                        const dotColor = isGranted ? 'bg-emerald-500' : isRevoked ? 'bg-red-500' : 'bg-amber-400';
                        const textColor = isGranted ? 'text-emerald-700 dark:text-emerald-400' : isRevoked ? 'text-red-600 dark:text-red-400' : 'text-amber-700 dark:text-amber-400';
                        const bgColor = isGranted ? 'bg-emerald-50 border-emerald-100 dark:bg-emerald-950/30 dark:border-emerald-900/40' : isRevoked ? 'bg-red-50 border-red-100 dark:bg-red-950/30 dark:border-red-900/40' : 'bg-amber-50 border-amber-100 dark:bg-amber-950/30 dark:border-amber-900/40';
                        return (
                          <div key={i} className="relative">
                            <div className={`absolute -left-[21px] top-3 w-3 h-3 rounded-full border-2 border-white dark:border-slate-900 ${dotColor}`} />
                            <div className={`p-4 rounded-xl border ${bgColor}`}>
                              <div className="flex items-center gap-2 mb-1">
                                <ChevronRight className={`w-3.5 h-3.5 ${textColor}`} />
                                <span className={`text-xs font-bold uppercase tracking-wider ${textColor}`}>{isFirstSeen(event.details) ? 'On the register' : event.status}</span>
                                <span className="text-xs text-slate-400 dark:text-slate-500 ml-auto">{event.date}</span>
                              </div>
                              <p className="text-sm text-slate-700 dark:text-slate-300">{event.details}</p>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* Notes (for non-licensed / revoked companies) */}
                {result.notes && result.status !== 'Licensed' && (
                  <div className="mb-8 p-4 rounded-xl border border-amber-100 bg-amber-50 text-sm text-amber-800 dark:border-amber-900/40 dark:bg-amber-950/30 dark:text-amber-300">
                    <span className="font-bold block mb-1">Additional information</span>
                    {result.notes}
                  </div>
                )}

                {/* Possible matches — the search wasn't an exact/confirmed hit, so
                    surface similarly-named entries (current or historically revoked)
                    for the user to pick, rather than silently guessing which one they
                    meant. Each is tagged with its status so a revoked suggestion never
                    looks like a live one. */}
                {result.candidates && result.candidates.length > 0 && (
                  <div className="mb-8">
                    <h4 className="text-sm font-bold text-slate-900 dark:text-slate-100 mb-1">
                      {result.candidates.length === 1 ? 'Possible match' : 'Possible matches'}
                    </h4>
                    <p className="text-xs text-slate-500 dark:text-slate-400 mb-4">
                      {`No exact entry was found for "${searchTerm}". These are similarly named. Pick the one you meant and we'll check its confirmed status.`}
                    </p>
                    {candidateList}
                  </div>
                )}

              </div>
              )}
            </div>
            </Reveal>
          )}
        </div>

        {/* Right Column: Recently Added & Revoked Sponsors */}
        <div className="bg-slate-900 rounded-3xl p-6 md:p-8 text-white relative overflow-hidden">
          <div className="absolute top-0 right-0 w-64 h-64 bg-blue-500/20 rounded-full blur-3xl -translate-y-1/2 translate-x-1/2 pointer-events-none"></div>

          <div className="relative z-10">
            <h3 className="text-xl font-bold mb-2 flex items-center gap-2">
              <RefreshCcw className="w-5 h-5 text-blue-400" />
              Recently Added &amp; Removed
            </h3>
            <p className="text-xs text-slate-400 mb-6 leading-relaxed border-b border-slate-800 pb-4">
              {movements && movements.date
                ? `Recent changes to the sponsor register, up to ${formatMovementDate(movements.date)}. A selection is shown.`
                : 'The latest companies added to and removed from the official sponsor register.'}
            </p>

            <div className="space-y-4 max-h-[500px] overflow-y-auto pr-2 scrollbar-thin scrollbar-thumb-slate-600 scrollbar-track-transparent hover:scrollbar-thumb-slate-500 transition-colors">
              {changesLoading ? (
                [1, 2, 3].map(i => (
                  <div key={i} className="animate-pulse space-y-2">
                    <div className="h-4 bg-slate-700 rounded w-3/4"></div>
                    <div className="h-10 bg-slate-800 rounded w-full"></div>
                  </div>
                ))
              ) : (movements?.items ?? []).length > 0 ? (
                (movements?.items ?? []).map((item, idx) => (
                  <button
                    key={`${item.company}-${idx}`}
                    type="button"
                    onClick={() => handleDirectorySelect(item.company, item.town)}
                    aria-label={`Check ${item.company}`}
                    className="w-full text-left flex items-start justify-between gap-3 border-b border-slate-800 pb-3 last:border-0 last:pb-0 group cursor-pointer"
                  >
                    <div className="min-w-0">
                      <h4 className="text-sm font-semibold text-slate-100 truncate group-hover:text-blue-300 transition-colors">{item.company}</h4>
                      <p className="text-xs text-slate-400 mt-0.5 truncate">{item.town || 'UK'}</p>
                    </div>
                    <div className="text-right flex-shrink-0">
                      <span className={`text-[10px] font-bold uppercase tracking-wider px-2 py-1 rounded-full ${item.type === 'added' ? 'bg-emerald-500/15 text-emerald-400' : 'bg-red-500/15 text-red-400'}`}>
                        {item.type === 'added' ? 'Added' : 'Removed'}
                      </span>
                      <p className="text-[10px] text-slate-500 mt-1">{item.date.slice(0, 10)}</p>
                    </div>
                  </button>
                ))
              ) : (
                <div className="text-center p-4">
                  <ShieldAlert className="w-6 h-6 mx-auto text-slate-600 mb-2" />
                  <p className="text-sm text-slate-500">No sponsor movements recorded yet.</p>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
      </>
      )}
      </div>
    </div>
  );
};
