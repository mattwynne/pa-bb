/* Generated from shared/connection-ui/connection-ui.tsx. Do not edit this copy. */
// Shared source: run `node scripts/sync-connection-ui.mjs` after changes.
import type { ComponentPropsWithRef, ReactNode } from 'react';
import { UrlLink } from '@get-bb/plugin-sdk/app';
import { Alert } from './components/ui/alert.js';
import { Button } from './components/ui/button.js';
import { DelayedLoading } from './components/ui/delayed-loading.js';
import { EmptyState } from './components/ui/empty-state.js';
import { ResourceStatus, type ResourceStatusTone } from './components/ui/resource/atoms.js';

type ButtonProps = ComponentPropsWithRef<'button'> & { tone?: 'primary' | 'secondary' | 'quiet' };
const buttonVariants = { primary: 'default', secondary: 'outline', quiet: 'ghost' } as const;
export function ConnectionButton({ tone = 'quiet', className = '', type = 'button', ...props }: ButtonProps) {
  return <Button {...props} type={type} variant={buttonVariants[tone]} size="sm"
    className={`pa-connection__button h-auto min-h-8 whitespace-normal py-1.5 max-md:pointer-coarse:min-h-10 focus-visible:ring-0 ${className}`} />;
}

export function ConnectionHeading({ title, count, description, action }: { title: string; count?: number; description?: ReactNode; action?: ReactNode }) {
  return <div className="pa-connection__heading">
    <div><h3 className="pa-connection__title">{title}{count !== undefined && <span className="pa-connection__count">{count}</span>}</h3>
      {description && <p className="pa-connection__description">{description}</p>}</div>
    {action}
  </div>;
}

export function ConnectionAccounts({ children }: { children: ReactNode }) {
  return <ul className="pa-connection__accounts">{children}</ul>;
}

export function ConnectionAccount({ initial, label, caption, status, tone = 'success', action, unavailable = false }: {
  initial: string; label: string; caption?: string; status: string; tone?: ResourceStatusTone; action?: ReactNode; unavailable?: boolean;
}) {
  return <li className="pa-connection__account">
    <span className="pa-connection__avatar" aria-hidden="true">{initial}</span>
    <span className="pa-connection__identity">
      <span className={`pa-connection__account-name${unavailable ? ' pa-connection__account-name--unavailable' : ''}`}>{label}</span>
      {caption && <span className="pa-connection__account-caption">{caption}</span>}
    </span>
    <div className="pa-connection__account-end">
      <ConnectionStatus tone={tone}>{status}</ConnectionStatus>
      {action}
    </div>
  </li>;
}

export function ConnectionStatus({ tone, children }: { tone: ResourceStatusTone; children: ReactNode }) {
  return <span className="pa-connection__status"><ResourceStatus tone={tone}>{children}</ResourceStatus></span>;
}
export function ConnectionEmpty({ children }: { children: string }) {
  return <EmptyState message={children} />;
}
export function ConnectionLoading({ children }: { children: string }) {
  return <p className="pa-connection__loading" role="status"><DelayedLoading>{children}</DelayedLoading></p>;
}
export function ConnectionAlert({ children, severity = 'error' }: { children: ReactNode; severity?: 'error' | 'warning' }) {
  return <Alert className="pa-connection__alert" variant={severity === 'error' ? 'destructive' : 'default'}
    role={severity === 'error' ? 'alert' : 'status'}>{children}</Alert>;
}
export function ConnectionFooter({ children }: { children: ReactNode }) {
  return <div className="pa-connection__footer">{children}</div>;
}
export function ConnectionGuide({ href, children = 'Setup guide' }: { href: string; children?: ReactNode }) {
  return <UrlLink className="pa-connection__guide" href={href}>{children}</UrlLink>;
}
export function ConnectionSetup({ title, children }: { title: string; children: ReactNode }) {
  return <div className="pa-connection__onboarding"><h4>{title}</h4>{children}</div>;
}
export function ConnectionDisclosure({ summary, children, open = false }: { summary: string; children: ReactNode; open?: boolean }) {
  return <details className="pa-connection__disclosure" open={open}><summary>{summary}</summary>{children}</details>;
}
