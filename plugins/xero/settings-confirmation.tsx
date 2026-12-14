import { useState, type RefObject } from 'react';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from './components/ui/alert-dialog.js';

export type Confirmation = {
  trigger: HTMLButtonElement;
  title: string;
  description: string;
  label: string;
  run: () => Promise<void>;
};

export function SettingsConfirmation({ confirmation, onClose, fallback }: {
  confirmation: Confirmation;
  onClose: () => void;
  fallback: RefObject<HTMLElement | null>;
}) {
  const [pending, setPending] = useState(false);
  return <AlertDialog open onOpenChange={open => { if (!open && !pending) onClose(); }}>
    <AlertDialogContent className="max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] overflow-y-auto rounded-lg wrap-anywhere"
      onCloseAutoFocus={event => {
        event.preventDefault();
        confirmation.trigger.focus();
        if (document.activeElement !== confirmation.trigger) fallback.current?.focus();
      }}>
      <AlertDialogHeader>
        <AlertDialogTitle>{confirmation.title}</AlertDialogTitle>
        <AlertDialogDescription>{confirmation.description}</AlertDialogDescription>
      </AlertDialogHeader>
      <AlertDialogFooter>
        <AlertDialogCancel className="h-11 aria-disabled:opacity-50" aria-disabled={pending}>Cancel</AlertDialogCancel>
        <AlertDialogAction className="h-11 aria-disabled:opacity-50" aria-disabled={pending} onClick={async event => {
          event.preventDefault();
          if (pending) return;
          setPending(true);
          try { await confirmation.run(); }
          finally { onClose(); }
        }}>{pending ? 'Working…' : confirmation.label}</AlertDialogAction>
      </AlertDialogFooter>
    </AlertDialogContent>
  </AlertDialog>;
}
