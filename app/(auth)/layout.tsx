import type { Metadata, Viewport } from 'next';
import { homeScreenAppMetadata, homeScreenAppViewport } from '@/lib/home-screen-app';

// The sign-in page carries the Home Screen app too: a DJ who opens it in Safari
// can install from there (lib/home-screen-app.ts). Only /login lives in this group.
export const metadata: Metadata = homeScreenAppMetadata;
export const viewport: Viewport = homeScreenAppViewport;

export default function AuthLayout({ children }: { children: React.ReactNode }) {
  return <>{children}</>;
}
