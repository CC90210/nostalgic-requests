import type { Metadata, Viewport } from 'next';

/**
 * Home Screen app: the metadata that lets a DJ install the dashboard from Safari
 * (Share > Add to Home Screen) as a full-screen app with its own icon and name.
 *
 * WHERE IT GOES: the DJ side only, app/dashboard/layout.tsx and app/(auth)/layout.tsx
 * (the sign-in page). Never the root layout. The audience opens the public request
 * page (/e/<slug>) from a QR code, and the landing, pricing and legal pages are for
 * prospects; anyone who saves one of those must get a plain bookmark, not the DJ's
 * dashboard. Metadata merges down from the root layout, so putting the manifest there
 * would put it on every guest page.
 *
 * The files are public/manifest.webmanifest and public/icon-*.png. The touch icon is
 * app/apple-icon.png (180x180, Next's file convention), linked from every page.
 */

/** The app's page background (bg-[#0A0A0B] in app/layout.tsx), painted behind the status bar and the splash. */
export const HOME_SCREEN_THEME_COLOR = '#0A0A0B';

export const homeScreenAppMetadata: Metadata = {
  manifest: '/manifest.webmanifest',
  appleWebApp: {
    capable: true,
    // The label under the icon. iOS truncates it at about 12 characters.
    title: 'Nostalgic',
    // The app is dark: "default" would draw a white status bar above it.
    statusBarStyle: 'black',
  },
  // Next emits mobile-web-app-capable; older iOS reads the prefixed tag.
  other: { 'apple-mobile-web-app-capable': 'yes' },
};

export const homeScreenAppViewport: Viewport = {
  themeColor: HOME_SCREEN_THEME_COLOR,
};
