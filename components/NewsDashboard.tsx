import React from 'react';
import { Newspaper } from 'lucide-react';
import { OfficialNews } from './OfficialNews';
import { Reveal } from './Reveal';
import { SectionMotif } from './SectionMotif';

export const NewsDashboard: React.FC = () => {
  return (
    <div className="max-w-[1600px] mx-auto p-4 md:p-8">
      <Reveal className="relative isolate mb-8">
        <SectionMotif icon={Newspaper} className="-top-10 right-0 w-44 h-44 text-slate-900/[0.05] dark:text-slate-400/10 -rotate-12" />
        <h2 className="text-3xl md:text-4xl font-extrabold text-slate-900 dark:text-slate-100 tracking-tight">News from GOV.UK</h2>
      </Reveal>

      <Reveal>
        <OfficialNews />
      </Reveal>

      {/* Common questions: helps people (and search engines) find each tool */}
      <Reveal className="mt-12">
        <section
          aria-labelledby="faq-heading"
          className="bg-white/70 dark:bg-slate-900/60 rounded-3xl border border-slate-200/70 dark:border-slate-800 p-6 md:p-8"
        >
          <h2
            id="faq-heading"
            className="text-xl font-bold text-slate-900 dark:text-slate-100 mb-5"
          >
            Common questions
          </h2>
          <div className="space-y-3">
            <details className="rounded-xl border border-slate-200/70 dark:border-slate-800 bg-white/80 dark:bg-slate-900/70 p-4">
              <summary className="cursor-pointer text-sm font-semibold text-slate-800 dark:text-slate-200">
                How do I check if a company is a licensed sponsor in the UK?
              </summary>
              <p className="mt-2 text-sm text-slate-600 dark:text-slate-400 leading-relaxed">
                Open the Sponsors tab and search any employer. Results come from the
                official GOV.UK register of licensed sponsors, so you can see whether
                the licence is active and browse other companies in the same industry.
              </p>
            </details>
            <details className="rounded-xl border border-slate-200/70 dark:border-slate-800 bg-white/80 dark:bg-slate-900/70 p-4">
              <summary className="cursor-pointer text-sm font-semibold text-slate-800 dark:text-slate-200">
                Where can I find the latest UK immigration rule changes?
              </summary>
              <p className="mt-2 text-sm text-slate-600 dark:text-slate-400 leading-relaxed">
                The News page lists the latest Immigration Rules changes and official news,
                copied from GOV.UK with links to the originals.
              </p>
            </details>
            <details className="rounded-xl border border-slate-200/70 dark:border-slate-800 bg-white/80 dark:bg-slate-900/70 p-4">
              <summary className="cursor-pointer text-sm font-semibold text-slate-800 dark:text-slate-200">
                What does &quot;leave to remain&quot; mean?
              </summary>
              <p className="mt-2 text-sm text-slate-600 dark:text-slate-400 leading-relaxed">
                It means permission to stay in the UK for a limited time.
              </p>
            </details>
            <details className="rounded-xl border border-slate-200/70 dark:border-slate-800 bg-white/80 dark:bg-slate-900/70 p-4">
              <summary className="cursor-pointer text-sm font-semibold text-slate-800 dark:text-slate-200">
                How can I follow immigration petitions in the UK?
              </summary>
              <p className="mt-2 text-sm text-slate-600 dark:text-slate-400 leading-relaxed">
                The Petitions tab shows live signature counts for immigration
                petitions before UK Parliament, and how close each one is to being
                considered for a debate.
              </p>
            </details>
          </div>
        </section>
      </Reveal>
    </div>
  );
};
