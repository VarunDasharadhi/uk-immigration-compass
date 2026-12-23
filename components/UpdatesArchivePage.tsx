import React, { useEffect } from 'react';
import { Link } from 'react-router-dom';
import { pageview } from '@vercel/analytics';
import { ArrowLeft, Archive } from 'lucide-react';
import { AnimatedBackground } from './AnimatedBackground';
import { PageHero } from './PageHero';
import { ArchiveArt } from './bandArt';
import { OfficialNews } from './OfficialNews';
import { setPageMeta } from '../utils/seo';

export const UpdatesArchivePage: React.FC = () => {
  useEffect(() => {
    setPageMeta(
      'Official News',
      'Immigration news and rule changes from GOV.UK.',
      '/updates/archive'
    );
  }, []);

  // This route renders outside MainApp, so nobody else sends its pageview.
  useEffect(() => {
    pageview({ route: '/updates/archive', path: '/updates/archive' });
  }, []);

  return (
    <div className="relative min-h-screen bg-gradient-to-b from-slate-50 via-slate-100 to-slate-50 dark:from-slate-950 dark:via-slate-950 dark:to-slate-900 overflow-x-hidden">
      <AnimatedBackground />
      <header className="sticky top-0 z-50 border-b border-slate-800 bg-gradient-to-r from-[#0a1428] via-slate-900 to-[#0a1428]">
        <div className="max-w-[1600px] mx-auto px-4 sm:px-6 h-18 sm:h-20 flex items-center gap-4">
          <Link
            to="/"
            className="flex items-center gap-2 text-sm font-semibold text-slate-400 hover:text-blue-400 transition-colors"
          >
            <ArrowLeft className="w-4 h-4" />
            Back to UK Immigration Compass
          </Link>
        </div>
      </header>

      <PageHero
        icon={Archive}
        title="Official News"
        description="Immigration news and rule changes from GOV.UK."
        headingLevel="h1"
        art={<ArchiveArt />}
      />

      <div className="relative z-10 max-w-[1600px] mx-auto p-4 md:p-8">
        <OfficialNews showAll />
      </div>
    </div>
  );
};
