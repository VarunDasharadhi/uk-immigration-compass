import React, { useEffect, useState } from 'react';
import { ExternalLink } from 'lucide-react';
import { apiClient } from '../services/apiClient';
import type { Explanation, ExplanationPoint, OfficialNews as OfficialNewsData } from '../types';

const PAGE_SIZE = 10;
const UNAVAILABLE_MESSAGE = 'We could not reach GOV.UK just now. Please try again shortly.';
const GOVUK_NEWS_LINK =
  'https://www.gov.uk/search/news-and-communications?organisations%5B%5D=uk-visas-and-immigration';

interface OfficialNewsProps {
  showAll?: boolean;
}

function formatDate(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/London',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  }).format(date);
}

function formatCheckedAt(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const time = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/London',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(date);
  return `${time}, ${formatDate(value)}`;
}

function safeGovUrl(url: string): string | null {
  return typeof url === 'string' && url.startsWith('https://www.gov.uk/') ? url : null;
}

const TitleLink: React.FC<{ title: string; url: string; className: string }> = ({
  title,
  url,
  className,
}) => {
  const href = safeGovUrl(url);
  if (!href) return <span className={`${className} text-slate-900 dark:text-slate-100`}>{title}</span>;
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className={`${className} text-blue-700 dark:text-blue-400 hover:underline`}
    >
      {title}
    </a>
  );
};

const ExplanationSection: React.FC<{ title: string; points?: ExplanationPoint[]; emptyText?: string }> = ({
  title,
  points,
  emptyText,
}) => (
  <div className="mt-4">
    <h4 className="text-sm font-semibold text-slate-900 dark:text-slate-100">{title}</h4>
    {points && points.length > 0 ? (
      <ul className="mt-2 list-disc pl-5 space-y-1 text-sm text-slate-600 dark:text-slate-400 leading-relaxed">
        {points.map((point, index) => (
          <li key={index} className="break-words">
            {point.text}
          </li>
        ))}
      </ul>
    ) : emptyText ? (
      <p className="mt-2 text-sm text-slate-600 dark:text-slate-400 leading-relaxed">{emptyText}</p>
    ) : null}
  </div>
);

const ExplanationDetails: React.FC<{ explanation: Explanation; isSample?: boolean }> = ({
  explanation,
  isSample = false,
}) => {
  const quotes = [
    ...explanation.whatChanges,
    ...explanation.whoIsAffected,
    ...explanation.startDates,
  ].map(point => point.quote);

  return (
    <details className="mt-3 rounded-lg border border-slate-200/70 dark:border-slate-800 p-3">
      <summary className="cursor-pointer text-sm font-semibold text-blue-700 dark:text-blue-400">
        Plain English summary (AI)
      </summary>
      <div className="mt-3">
        <p className="text-xs sm:text-sm text-slate-500 dark:text-slate-400 leading-relaxed break-words">
          Written by AI from the linked GOV.UK page. Not legal advice. Check the original.
        </p>
        {isSample ? (
          <p className="text-xs sm:text-sm text-slate-500 dark:text-slate-400 leading-relaxed break-words">
            Preview sample, not produced by the live system.
          </p>
        ) : null}
        <ExplanationSection title="What changes" points={explanation.whatChanges} />
        {explanation.whoIsAffected.length > 0 ? (
          <ExplanationSection title="Who is affected" points={explanation.whoIsAffected} />
        ) : null}
        <ExplanationSection
          title="When it starts"
          points={explanation.startDates}
          emptyText="We could not find a start date in this document."
        />
        {quotes.length > 0 ? (
          <details className="mt-4">
            <summary className="cursor-pointer text-xs sm:text-sm text-slate-600 dark:text-slate-400">
              Show the wording this comes from
            </summary>
            <ul className="mt-2 list-disc pl-5 space-y-1 text-xs sm:text-sm text-slate-600 dark:text-slate-400 leading-relaxed">
              {quotes.map((quote, index) => (
                <li key={index} className="break-words">
                  {quote}
                </li>
              ))}
            </ul>
          </details>
        ) : null}
      </div>
    </details>
  );
};

const cardClass =
  'bg-white/80 dark:bg-slate-900/70 rounded-3xl border border-slate-200/70 dark:border-slate-800 shadow-sm dark:shadow-black/20 p-5 sm:p-8';

export const OfficialNews: React.FC<OfficialNewsProps> = ({ showAll = false }) => {
  const [data, setData] = useState<OfficialNewsData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [visible, setVisible] = useState(PAGE_SIZE);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    apiClient
      .fetchOfficialNews()
      .then(result => {
        if (!active) return;
        setData(result);
        setLoading(false);
      })
      .catch(err => {
        if (!active) return;
        const message =
          typeof err?.message === 'string' && err.message.trim().length > 0
            ? err.message
            : UNAVAILABLE_MESSAGE;
        setError(message);
        setData(null);
        setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  if (loading) {
    return (
      <section className={cardClass} aria-busy="true">
        <p className="text-sm sm:text-base text-slate-600 dark:text-slate-400">
          Loading official news from GOV.UK...
        </p>
      </section>
    );
  }

  if (error) {
    return (
      <section className={cardClass} role="alert">
        <p className="text-sm sm:text-base text-slate-700 dark:text-slate-300 leading-relaxed break-words">
          {error}
        </p>
        <a
          href={GOVUK_NEWS_LINK}
          target="_blank"
          rel="noopener noreferrer"
          className="mt-4 inline-flex items-start gap-2 text-sm sm:text-base font-semibold text-blue-700 dark:text-blue-400 hover:underline break-words"
        >
          <ExternalLink className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
          <span>Search immigration news on GOV.UK</span>
        </a>
      </section>
    );
  }

  if (!data) return null;

  const news = showAll ? data.news : data.news.slice(0, visible);
  const hasMore = !showAll && visible < data.news.length;

  return (
    <div className="space-y-6">
      <p className="text-xs sm:text-sm text-slate-500 dark:text-slate-400 leading-relaxed px-1 break-words">
        Titles and official summaries are copied word for word from GOV.UK. Read from GOV.UK at{' '}
        {formatCheckedAt(data.checkedAt)}.
      </p>

      <section className={cardClass} aria-labelledby="rules-changes-heading">
        <h2
          id="rules-changes-heading"
          className="text-xl sm:text-2xl font-bold text-slate-900 dark:text-slate-100 tracking-tight"
        >
          Changes to the Immigration Rules
        </h2>
        <ul className="mt-5 space-y-4 border-t border-slate-200/70 dark:border-slate-800 pt-5">
          {data.rules.slice(0, 5).map((rule, index) => (
            <li key={`${rule.url}-${index}`} className="min-w-0">
              <TitleLink
                title={rule.title}
                url={rule.url}
                className="text-sm sm:text-base font-semibold break-words"
              />
              <p className="mt-1 text-xs sm:text-sm text-slate-500 dark:text-slate-400">
                Updated on GOV.UK {formatDate(rule.date)}
              </p>
              {rule.explanation ? (
                <ExplanationDetails
                  explanation={rule.explanation}
                  isSample={rule.explanationIsSample}
                />
              ) : null}
            </li>
          ))}
        </ul>
      </section>

      <section className={cardClass} aria-labelledby="latest-news-heading">
        <h2
          id="latest-news-heading"
          className="text-xl sm:text-2xl font-bold text-slate-900 dark:text-slate-100 tracking-tight"
        >
          Latest news
        </h2>
        <ul className="mt-5 divide-y divide-slate-200/70 dark:divide-slate-800">
          {news.map((item, index) => (
            <li key={`${item.url}-${index}`} className="py-4 first:pt-0 last:pb-0 min-w-0">
              <p className="text-xs sm:text-sm text-slate-500 dark:text-slate-400 break-words">
                {item.type ? (
                  <>
                    <span>{item.type}</span>
                    <span aria-hidden="true"> · </span>
                  </>
                ) : null}
                <span>{formatDate(item.date)}</span>
              </p>
              <div className="mt-1.5">
                <TitleLink
                  title={item.title}
                  url={item.url}
                  className="text-sm sm:text-base font-semibold break-words"
                />
              </div>
              {item.summary ? (
                <p className="mt-2 text-sm text-slate-600 dark:text-slate-400 leading-relaxed break-words">
                  {item.summary}
                </p>
              ) : null}
              {item.explanation ? (
                <ExplanationDetails
                  explanation={item.explanation}
                  isSample={item.explanationIsSample}
                />
              ) : null}
            </li>
          ))}
        </ul>
        {hasMore && (
          <div className="mt-5 border-t border-slate-200/70 dark:border-slate-800 pt-5">
            <button
              type="button"
              onClick={() => setVisible(count => count + PAGE_SIZE)}
              className="w-full sm:w-auto rounded-xl bg-blue-700 hover:bg-blue-600 px-5 py-2.5 text-sm font-semibold text-white transition-colors"
            >
              Show more
            </button>
          </div>
        )}
      </section>
    </div>
  );
};
