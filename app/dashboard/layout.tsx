import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';
import { homeScreenAppMetadata, homeScreenAppViewport } from '@/lib/home-screen-app';
import DashboardShell from './DashboardShell';

// The DJ's dashboard is the installable app (lib/home-screen-app.ts). The shell
// is a client component, which cannot export metadata, so this server layout
// carries it and renders the shell.
export const metadata: Metadata = homeScreenAppMetadata;
export const viewport: Viewport = homeScreenAppViewport;

export default function DashboardLayout({ children }: { children: ReactNode }) {
  return <DashboardShell>{children}</DashboardShell>;
}
