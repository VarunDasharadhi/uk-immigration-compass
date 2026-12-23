import React from 'react';
import { ExternalLink, Newspaper } from 'lucide-react';

const GOV_LINKS = [
  {
    href: 'https://www.gov.uk/browse/visas-immigration',
    label: 'Visas and immigration on GOV.UK',
  },
  {
    href: 'https://www.gov.uk/government/organisations/uk-visas-and-immigration',
    label: 'UK Visas and Immigration',
  },
  {
    href: 'https://www.gov.uk/guidance/immigration-rules',
    label: 'Immigration Rules',
  },
  {
    href: 'https://www.gov.uk/government/collections/immigration-rules-statement-of-changes',
    label: 'Changes to the Immigration Rules',
  },
];

export const NewsPaused: React.FC = () => (
  <section
    aria-labelledby="news-paused-heading"
    className="bg-white/80 dark:bg-slate-900/70 rounded-3xl border border-slate-200/70 dark:border-slate-800 shadow-sm dark:shadow-black/20 p-6 sm:p-8"
  >
    <div className="flex items-start gap-4">
      <div className="hidden sm:flex w-11 h-11 shrink-0 items-center justify-center rounded-2xl bg-slate-100 dark:bg-slate-800">
        <Newspaper className="w-5 h-5 text-slate-500 dark:text-slate-400" aria-hidden="true" />
      </div>
      <div className="min-w-0">
        <h2
          id="news-paused-heading"
          className="text-xl sm:text-2xl font-bold text-slate-900 dark:text-slate-100 tracking-tight"
        >
          News is paused
        </h2>
        <p className="mt-3 text-sm sm:text-base text-slate-600 dark:text-slate-400 leading-relaxed">
          Last updated: 30 November 2026. We are not adding new items, so check GOV.UK for the current rules.
        </p>
      </div>
    </div>
    <ul className="mt-6 space-y-2.5 border-t border-slate-200/70 dark:border-slate-800 pt-5">
      {GOV_LINKS.map(link => (
        <li key={link.href}>
          <a
            href={link.href}
            target="_blank"
            rel="noopener noreferrer"
            className="group inline-flex items-start gap-2 text-sm sm:text-base font-semibold text-blue-700 dark:text-blue-400 hover:text-blue-800 dark:hover:text-blue-300 transition-colors break-words"
          >
            <ExternalLink className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
            <span>{link.label}</span>
          </a>
        </li>
      ))}
    </ul>
  </section>
);
