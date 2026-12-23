import React from 'react';
import { BookOpen } from 'lucide-react';
import { PageHero } from './PageHero';
import { JargonArt } from './bandArt';
import { Reveal } from './Reveal';

export const SimplifierTool: React.FC = () => {
  return (
    <div>
      <PageHero
        icon={BookOpen}
        title="Legal Jargon Buster"
        description="This tool is switched off."
        art={<JargonArt />}
      />

      <div className="max-w-3xl mx-auto p-4 md:p-8">
        <Reveal>
          <div className="bg-white dark:bg-slate-900 rounded-3xl shadow-xl shadow-slate-200/50 dark:shadow-black/30 border border-slate-200 dark:border-slate-700 p-6 sm:p-8">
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
        </Reveal>
      </div>
    </div>
  );
};
