import React from 'react';
import { ShieldCheck } from 'lucide-react';
import newsModels from '../data/news-models.json';

const OPENROUTER_IDS = new Set([
  'nvidia/nemotron-3-ultra-550b-a55b:free',
  'z-ai/glm-5.3:free',
  'google/gemma-4-26b-a4b-it:free',
]);

function listedModelIds(): string[] {
  const config = newsModels as { freeWriters?: unknown; freeCheckers?: unknown };
  const writers = Array.isArray(config.freeWriters) ? config.freeWriters : [];
  const checkers = Array.isArray(config.freeCheckers) ? config.freeCheckers : [];
  return [...writers, ...checkers].filter((id): id is string => typeof id === 'string');
}

function newsSentence(): string {
  const listed = listedModelIds();
  const cloudflare = listed.some(id => id.startsWith('@cf/'));
  const openRouter = listed.some(id => OPENROUTER_IDS.has(id));
  if (!cloudflare && !openRouter) {
    return 'public GOV.UK text is sent to Anthropic, an AI company, to write the plain English summaries, check them and spot two pages about the same change. No visitor data is sent for this.';
  }
  const names = ['Anthropic'];
  if (cloudflare) names.push('Cloudflare');
  if (openRouter) names.push('OpenRouter');
  const joined =
    names.length === 2
      ? `${names[0]} and ${names[1]}`
      : `${names[0]}, ${names[1]} and ${names[2]}`;
  return `public GOV.UK text is sent to ${joined} to write the plain English summaries, check them and spot two pages about the same change. No visitor data is sent for this.`;
}

const Section: React.FC<{ title: string; children: React.ReactNode }> = ({ title, children }) => (
  <section className="mb-10">
    <h2 className="text-xl font-bold text-slate-900 dark:text-slate-100 mb-3">{title}</h2>
    <div className="text-slate-600 dark:text-slate-400 leading-relaxed space-y-3">{children}</div>
  </section>
);

export const PrivacyPolicy: React.FC = () => {
  return (
    <div className="max-w-3xl mx-auto p-4 md:p-8">
      <div className="text-center mb-12">
        <div className="inline-flex items-center justify-center p-3 bg-blue-50 dark:bg-blue-950/40 rounded-2xl mb-6">
          <ShieldCheck className="w-8 h-8 text-blue-600 dark:text-blue-400" />
        </div>
        <h1 className="text-3xl md:text-4xl font-extrabold text-slate-900 dark:text-slate-100 tracking-tight mb-4">
          Privacy Policy
        </h1>
        <p className="text-slate-500 dark:text-slate-400">Last updated 24 December 2026</p>
      </div>

      <div className="bg-white dark:bg-slate-900 rounded-3xl shadow-lg shadow-slate-200/50 dark:shadow-black/30 border border-slate-200 dark:border-slate-700 p-6 md:p-10">
        <Section title="The short version">
          <p>
            UK Immigration Compass is a free, non-profit information tool. There are no
            accounts and no logins. New email sign-ups are closed. If you signed up for email
            alerts before, we still hold your email address. We do not sell data.
          </p>
        </Section>

        <Section title="What we collect">
          <p>
            <strong>Anonymous usage analytics.</strong> We use Vercel Web Analytics to see
            totals, such as how many people visited, which pages are popular, clicks on
            Donate and whether a sponsor search found a match. It does not use cookies and
            does not track you across sites.
          </p>
          <p>
            <strong>IP address, to prevent abuse.</strong> When you use the sponsor checker or
            the sponsor directory, your IP address is kept in our database for a few minutes
            to limit how many requests one visitor can make. For the Jargon Buster we keep a
            scrambled code made from your IP address for up to two days, to limit how much one
            visitor can use it. Our host, Vercel, also keeps standard server logs.
          </p>
          <p>
            <strong>Company names you search for.</strong> They are sent to Companies House
            to look up the company. The company name and that answer are saved in our database
            so it loads faster next time, without your name or IP address. Do not type
            personal details into the search box.
          </p>
          <p>
            <strong>Email addresses from earlier sign-ups.</strong> We are not sending any
            alert emails. For each address we still hold the address, the sign-up date,
            whether it was confirmed and a random code used in the email links, stored with
            our database provider, Upstash. Our email provider, Resend, was given the address
            to send the confirmation and any alert emails. To have it removed, use the unsubscribe link in an
            email from us, or email developerworld.net@gmail.com.
          </p>
        </Section>

        <Section title="The Legal Jargon Buster">
          <p>
            When you paste text and press the button, our server blanks email addresses,
            phone numbers and Home Office style reference numbers it recognises, then sends
            the rest to Anthropic, an AI company in the United States, to write the
            explanation. It cannot recognise everything, so remove names, reference numbers
            and addresses first. We do not store or log the text or the answer.
          </p>
          <p>
            Anthropic says it deletes API text within 30 days, may keep text its systems
            flag as breaking its usage policy for up to 2 years, or longer where the law
            requires, and does not use it to train its models by default.{' '}
            <a
              href="https://privacy.claude.com/en/articles/7996866-how-long-do-you-store-my-organization-s-data"
              target="_blank"
              rel="noopener noreferrer"
              className="font-semibold text-blue-700 dark:text-blue-400 hover:underline"
            >
              How long Anthropic keeps API text
            </a>.
          </p>
        </Section>

        <Section title="What we don't do">
          <ul className="list-disc pl-5 space-y-2">
            <li>No account creation, passwords, or user profiles</li>
            <li>No cookies used for tracking or advertising</li>
            <li>No selling of personal data</li>
            <li>No ads on the site</li>
          </ul>
        </Section>

        <Section title="Data sources">
          <p>
            Sponsor licence information comes from the official GOV.UK register of licensed
            sponsors. Sponsor history and removals come from licensed-sponsors-uk.com, a site not
            run by the government. Petition data comes from UK Parliament's official petitions API. News and
            Immigration Rules changes are read from GOV.UK every night by our server. These are
            public datasets; we don't add any personal data from visitors into these sources.
          </p>
          <p>For the nightly news summaries: {newsSentence()}</p>
        </Section>

        <Section title="Changes to this policy">
          <p>
            If this policy changes, the update will be posted here with a new "last updated"
            date. Continued use of the site after a change means you accept the update.
          </p>
        </Section>

        <Section title="Questions">
          <p>
            If you have any questions about privacy on this site, reach out at{' '}
            <a href="mailto:developerworld.net@gmail.com" className="text-blue-600 dark:text-blue-400 hover:underline">
              developerworld.net@gmail.com
            </a>.
          </p>
        </Section>
      </div>
    </div>
  );
};
