'use client';

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import type { WudBinding } from '@/shared/image-updates';
import { WudBindingForm } from './forms';
import { WudMappingDiscovery } from './mapping-discovery';

export function StackWudMatch({
  workspaceId,
  stackId,
  binding,
  bindingHeld = false,
  pilotRevision,
  connectionRevision,
}: Readonly<{
  workspaceId: string;
  stackId: string;
  binding: WudBinding | null;
  bindingHeld?: boolean;
  pilotRevision?: string;
  connectionRevision: string | null;
}>) {
  // `linked` drops an old outcome once another control changes the match.
  const [result, setResult] = useState<{ message: string; linked: boolean } | null>(null);
  const output = useRef<HTMLOutputElement>(null);

  useEffect(() => {
    if (result) output.current?.focus();
  }, [result]);

  return (
    <div className="stack">
      {binding ? (
        <p className="wud-saved-match">
          {bindingHeld ? 'Saved WUD project ' : 'Using WUD project '}
          <code>{binding.project}</code> on Docker host <code>{binding.watcher}</code>.
        </p>
      ) : (
        <>
          <p className="muted">
            Find the running Compose project that matches this stack’s services and images.
          </p>
          <WudMappingDiscovery workspaceId={workspaceId} stackId={stackId} labelledBy="wud-mapping" />
          <p>
            <Link href={`/w/${workspaceId}/stacks/image-updates?view=setup#wud-matches`}>
              Match all stacks
            </Link>
          </p>
        </>
      )}
      {pilotRevision ? (
        <p>Confirm this pilot match before using it for image updates.</p>
      ) : bindingHeld ? (
        <p>
          Check the{' '}
          <Link href={`/w/${workspaceId}/stacks/image-updates#wud-matches`}>
            workspace reconciliation report
          </Link>{' '}
          before saving this match again.
        </p>
      ) : null}
      <output ref={output} tabIndex={-1}>
        {result?.linked === !!binding ? result.message : null}
      </output>
      <details key={pilotRevision ? 'pilot' : 'saved'} className="narrow wud-match-details">
        <summary>
          {pilotRevision ? 'Review pilot match' : binding ? 'Edit WUD match' : 'Enter WUD details manually'}
        </summary>
        <WudBindingForm
          key={pilotRevision ?? (binding ? binding.watcher + ':' + binding.project : 'unbound')}
          workspaceId={workspaceId}
          stackId={stackId}
          binding={binding}
          connectionRevision={connectionRevision}
          pilotRevision={pilotRevision}
          onResult={setResult}
        />
      </details>
    </div>
  );
}
