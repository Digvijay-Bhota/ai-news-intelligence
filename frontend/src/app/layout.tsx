import './globals.css';
import { ReactNode } from 'react';
import { SITE_URL, SITE_NAME, SITE_DESCRIPTION, SHARE_IMAGE } from '../lib/social-metadata';
import { Header } from '../components/Header';
import { UserArticlesProvider } from '../lib/userArticlesContext';
import { FollowsProvider } from '../lib/followsContext';
import { Inter, Lora } from 'next/font/google';
import Link from '../components/Link';
import { ISSUES_URL } from '../lib/site';
import { THEME_INIT_SCRIPT } from '../lib/theme';
import { ANALYTICS_BEACON_CONFIG, ANALYTICS_SCRIPT_URL } from '../lib/analytics';

const inter = Inter({ subsets: ['latin'], variable: '--font-sans', display: 'swap' });
const lora = Lora({ subsets: ['latin'], variable: '--font-serif', display: 'swap' });

const footerLink =
  'inline-flex min-h-[44px] items-center py-2 hover:text-ink hover:underline underline-offset-2 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent';

export const metadata = {
  metadataBase: new URL(SITE_URL),
  title: SITE_NAME,
  description: SITE_DESCRIPTION,
  openGraph: { type: 'website', siteName: SITE_NAME, title: SITE_NAME, description: SITE_DESCRIPTION, locale: 'en_US', images: [SHARE_IMAGE] },
  twitter: { card: 'summary_large_image', title: SITE_NAME, description: SITE_DESCRIPTION, images: [SHARE_IMAGE] },
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    // suppressHydrationWarning: the head script may set data-theme before React hydrates.
    <html lang="en" className={`${inter.variable} ${lora.variable}`} suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_INIT_SCRIPT }} />
        <link rel="manifest" href="/manifest.webmanifest" />
        <link rel="apple-touch-icon" href="/apple-touch-icon.png" />
      </head>
      <body className="min-h-screen bg-paper flex flex-col text-charcoal antialiased font-sans selection:bg-accent/20">
        <UserArticlesProvider>
          <FollowsProvider>
            <Header />

            <div className="flex-1 w-full mx-auto px-4 sm:px-6 lg:px-8 py-8 max-w-7xl">
              <main className="w-full">
                {children}
              </main>
            </div>
          </FollowsProvider>
        </UserArticlesProvider>

        <footer className="border-t border-divider py-12 mt-auto">
          <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 flex flex-col sm:flex-row justify-between items-center text-sm text-muted">
            <div className="mb-4 sm:mb-0 font-sans tracking-wide uppercase text-xs font-semibold">
              &copy; {new Date().getFullYear()} Intelligence Platform
            </div>
            <nav aria-label="Site information">
              <ul className="flex flex-wrap justify-center gap-x-5 gap-y-0 font-sans text-xs">
                <li><Link href="/about" className={footerLink}>About</Link></li>
                <li><Link href="/sources" className={footerLink}>Sources</Link></li>
                <li><Link href="/privacy" className={footerLink}>Privacy</Link></li>
                <li><Link href="/terms" className={footerLink}>Terms</Link></li>
                <li><Link href="/suggest" className={footerLink}>Suggest an idea</Link></li>
                <li>
                  <a href={ISSUES_URL} target="_blank" rel="noopener noreferrer" className={footerLink}>
                    Contact and takedown
                  </a>
                </li>
              </ul>
            </nav>
          </div>
        </footer>
        <script type="module" defer src={ANALYTICS_SCRIPT_URL} data-cf-beacon={ANALYTICS_BEACON_CONFIG} />
      </body>
    </html>
  );
}
