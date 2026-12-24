import 'server-only';
import { cookies } from 'next/headers';
import { notFound, redirect } from 'next/navigation';
import { cache } from 'react';
import type { AuthenticatedSession } from '@/server/application/auth-service';
import { getContainer } from '@/server/container';
import { isAppError } from '@/server/domain/errors';
import { sessionCookieName } from '@/server/http/cookies';

export async function getSession(): Promise<AuthenticatedSession | null> {
  const container = getContainer();
  const token = (await cookies()).get(sessionCookieName(container.config))?.value;
  return container.auth.resolveSession(token);
}

/** Protects server-rendered pages: first-run → /setup, anonymous → /login. */
export async function requireSession(): Promise<AuthenticatedSession> {
  const container = getContainer();
  if (await container.auth.isSetupRequired()) redirect('/setup');
  const session = await getSession();
  if (!session) redirect('/login');
  return session;
}

const openWorkspace = cache(async (workspaceId: string) => {
  const session = await requireSession();
  const container = getContainer();
  const workspace = await orNotFound(container.workspaces.get(workspaceId));
  return { session, container, workspace };
});

/**
 * The only way workspace pages and layouts reach application services. Next.js renders every segment of a
 * route independently, so a check in a parent layout does not stop a page below it from reading data and
 * writing it to the response. Each segment must await this first; React shares the lookup within a request.
 */
export async function requireWorkspace<P extends { workspaceId: string }>(params: Promise<P>) {
  const segment = await params;
  return { ...segment, ...(await openWorkspace(segment.workspaceId)) };
}

/** Maps domain NotFoundError to the Next.js 404 page. */
export async function orNotFound<T>(promise: Promise<T>): Promise<T> {
  try {
    return await promise;
  } catch (error) {
    if (isAppError(error) && error.status === 404) notFound();
    throw error;
  }
}
