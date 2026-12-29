import { useState, type ComponentProps } from 'react';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import { XIcon } from 'lucide-react';
import { cn } from '@/lib/utils';

export const Dialog = DialogPrimitive.Root;
export const DialogTrigger = DialogPrimitive.Trigger;
export const DialogClose = DialogPrimitive.Close;

export function DialogOverlay({ className, ...props }: ComponentProps<typeof DialogPrimitive.Overlay>) {
  return (
    <DialogPrimitive.Overlay
      className={cn(
        'fixed inset-0 z-50 bg-black/60 data-[state=closed]:animate-fade-out data-[state=open]:animate-fade-in',
        className
      )}
      {...props}
    />
  );
}

/** Last element outside any dialog to open one, for when one dialog hands over to the next. */
let pageOpener: HTMLElement | null = null;

/**
 * Radix only gives focus back to a DialogTrigger, and most dialogs here open from state instead.
 * Relies on DialogContent mounting when the dialog opens, before anything in it takes focus.
 */
function useFocusReturn(): (event: Event) => void {
  const [opener] = useState(() => {
    const el = document.activeElement;
    if (!(el instanceof HTMLElement) || el === document.body) return null;
    if (!el.closest('[role=dialog]')) pageOpener = el;
    return el;
  });
  return (event) => {
    event.preventDefault();
    const target = opener?.isConnected ? opener : pageOpener;
    const open = [
      ...document.querySelectorAll(':is([role=dialog], [role=alertdialog])[data-state=open]'),
    ];
    // The next dialog already has focus. It comes back here once that one closes.
    if (open.length > 0 && !open.some((dialog) => dialog.contains(target))) return;
    target?.focus();
    if (open.length === 0) pageOpener = null;
  };
}

export function DialogContent({
  className,
  children,
  ...props
}: ComponentProps<typeof DialogPrimitive.Content>) {
  const returnFocus = useFocusReturn();
  return (
    <DialogPrimitive.Portal>
      <DialogOverlay />
      <DialogPrimitive.Content
        data-slot="dialog-content"
        onCloseAutoFocus={returnFocus}
        className={cn(
          'fixed inset-x-0 top-[5dvh] z-50 mx-auto flex max-h-[90dvh] w-[calc(100%-1.5rem)] max-w-lg flex-col overflow-hidden rounded-xl border bg-card shadow-2xl outline-none data-[state=closed]:animate-pop-out data-[state=open]:animate-pop-in',
          className
        )}
        {...props}
      >
        {children}
        <DialogPrimitive.Close className="absolute top-4 right-4 rounded-sm p-1 text-muted-foreground outline-none hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50">
          <XIcon className="size-4" />
          <span className="sr-only">Close</span>
        </DialogPrimitive.Close>
      </DialogPrimitive.Content>
    </DialogPrimitive.Portal>
  );
}

export function DialogHeader({ className, ...props }: ComponentProps<'div'>) {
  return <div className={cn('shrink-0 border-b py-4 pr-12 pl-5', className)} {...props} />;
}

/**
 * Scrolling middle section; keeps the header and footer in view on long forms.
 * relative keeps Radix's hidden form inputs in here, or they make the whole dialog scrollable.
 * grid-cols-1 lets a grid body shrink below its widest child instead of scrolling sideways.
 */
export function DialogBody({ className, ...props }: ComponentProps<'div'>) {
  return <div className={cn('relative min-h-0 flex-1 grid-cols-1 overflow-y-auto p-5', className)} {...props} />;
}

export function DialogFooter({ className, ...props }: ComponentProps<'div'>) {
  return (
    <div
      className={cn('flex shrink-0 flex-wrap items-center justify-end gap-2 border-t px-5 py-3', className)}
      {...props}
    />
  );
}

export function DialogTitle({ className, ...props }: ComponentProps<typeof DialogPrimitive.Title>) {
  return <DialogPrimitive.Title className={cn('text-base font-semibold', className)} {...props} />;
}

export function DialogDescription({
  className,
  ...props
}: ComponentProps<typeof DialogPrimitive.Description>) {
  return (
    <DialogPrimitive.Description
      className={cn('mt-1 text-[13px] text-muted-foreground', className)}
      {...props}
    />
  );
}
