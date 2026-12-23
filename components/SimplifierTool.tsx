import React from 'react';
import { BookOpen, FileText } from 'lucide-react';
import { PageHero } from './PageHero';
import { JargonArt } from './bandArt';
import { Reveal } from './Reveal';

export const SimplifierTool: React.FC = () => {
  return (
    <div>
      <PageHero
        icon={BookOpen}
        title="Legal Jargon Buster"
        description="Received a confusing Home Office letter, or stuck on a clause you can't unpick? This tool is switched off for now, but a regulated adviser can help."
        art={<JargonArt />}
      />

      <div className="max-w-3xl mx-auto p-4 md:p-8">
        <Reveal>
          <div className="bg-white dark:bg-slate-900 rounded-3xl shadow-xl shadow-slate-200/50 dark:shadow-black/30 border border-slate-200 dark:border-slate-700 overflow-hidden">
            <div className="p-6 md:p-8">
              <div className="flex items-center justify-between mb-3">
                <label className="text-xs font-bold uppercase tracking-wider text-slate-400 dark:text-slate-500 flex items-center gap-2">
                  <FileText className="w-4 h-4" /> Help with a letter
                </label>
              </div>
              <p className="text-slate-600 dark:text-slate-300 leading-relaxed">
                The letter tool is switched off. To get help with a letter,{' '}
                <a
                  href="https://www.gov.uk/find-an-immigration-adviser"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="font-semibold text-blue-700 dark:text-blue-400 hover:underline"
                >
                  find a regulated immigration adviser
                </a>{' '}
                on GOV.UK.
              </p>
            </div>
          </div>
        </Reveal>
      </div>
    </div>
  );
};
