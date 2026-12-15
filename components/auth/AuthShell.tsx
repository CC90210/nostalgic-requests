/**
 * The frame of the password-reset pages: the sign-in page's look (app/(auth)/login),
 * shared so both pages stay consistent with it.
 */
import type { ReactNode } from "react";
import Image from "next/image";
import Link from "next/link";
import { ArrowLeft } from "lucide-react";

type Props = {
  title: string;
  intro?: string;
  children: ReactNode;
};

export function AuthShell({ title, intro, children }: Props) {
  return (
    <div className="min-h-screen bg-[#0A0A0B] flex flex-col p-4">
      <header className="w-full max-w-md mx-auto mb-4">
        <Link
          href="/login"
          className="inline-flex items-center gap-2 text-gray-400 hover:text-white transition-colors group"
        >
          <ArrowLeft className="w-4 h-4 group-hover:-translate-x-1 transition-transform" />
          Back to sign in
        </Link>
      </header>

      <main className="flex-1 flex items-center justify-center">
        <div className="absolute inset-0 overflow-hidden pointer-events-none">
          <div className="absolute top-1/4 left-1/4 w-[500px] h-[500px] bg-purple-600/20 rounded-full blur-[120px]" />
          <div className="absolute bottom-1/4 right-1/4 w-[500px] h-[500px] bg-pink-600/20 rounded-full blur-[120px]" />
        </div>

        <div className="relative z-10 w-full max-w-md">
          <div className="text-center mb-8">
            <Link
              href="/"
              className="inline-flex items-center justify-center w-20 h-20 rounded-2xl mb-4 shadow-lg shadow-purple-500/30 overflow-hidden bg-black border border-white/10"
            >
              <Image src="/logo.png" alt="Nostalgic Requests" width={80} height={80} className="w-full h-full object-cover" />
            </Link>
            <p className="text-gray-400">DJ Song Request System</p>
          </div>

          <div className="bg-[#1A1A1B]/80 backdrop-blur-xl border border-[#2D2D2D] rounded-2xl p-8 shadow-2xl">
            <h1 className="text-2xl font-semibold text-white">{title}</h1>
            {intro ? <p className="text-gray-400 text-sm mt-2 mb-6">{intro}</p> : <div className="mb-6" />}
            {children}
          </div>
        </div>
      </main>
    </div>
  );
}
