import * as React from 'react'
import * as DialogPrimitive from '@radix-ui/react-dialog'
import { X } from 'lucide-react'

import { cn } from '@/lib/utils'

const Dialog = DialogPrimitive.Root
const DialogTrigger = DialogPrimitive.Trigger
const DialogPortal = DialogPrimitive.Portal
const DialogClose = DialogPrimitive.Close

const DialogOverlay = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Overlay>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Overlay>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Overlay
    ref={ref}
    className={cn('fixed inset-0 z-50 bg-black/40 data-[state=open]:animate-fade-in', className)}
    {...props}
  />
))
DialogOverlay.displayName = DialogPrimitive.Overlay.displayName

const DialogContent = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Content>
>(({ className, children, onPointerDownOutside, onInteractOutside, ...props }, ref) => (
  <DialogPortal>
    <DialogOverlay />
    <DialogPrimitive.Content
      ref={ref}
      // Un clic en un AVISO (sonner) no es «clic afuera»: cerrar el aviso no
      // tiene que cerrar el diálogo (Bruno, 13-oct-2026: la X no cerraba nada).
      onPointerDownOutside={(e) => {
        if ((e.target as Element | null)?.closest?.('[data-sonner-toaster]')) e.preventDefault()
        onPointerDownOutside?.(e)
      }}
      onInteractOutside={(e) => {
        if ((e.target as Element | null)?.closest?.('[data-sonner-toaster]')) e.preventDefault()
        onInteractOutside?.(e)
      }}
      className={cn(
        'fixed left-1/2 top-1/2 z-50 grid w-full max-w-lg -translate-x-1/2 -translate-y-1/2 gap-3 border bg-background p-5 shadow-lg rounded-lg data-[state=open]:animate-fade-in',
        // Celular / tablet (navegador, < 1024 px): a pantalla completa, con su
        // propio desplazamiento y respetando la muesca. Gana a los anchos y
        // altos que cada pantalla le pasa (más específico). En la PC, nada.
        'movil:inset-0 movil:h-dvh movil:max-h-none movil:w-full movil:max-w-none movil:translate-x-0 movil:translate-y-0 movil:content-start movil:overflow-y-auto movil:rounded-none movil:border-0 movil:p-4 movil:pt-[max(1rem,env(safe-area-inset-top))] movil:pb-[max(1rem,env(safe-area-inset-bottom))]',
        className,
      )}
      {...props}
    >
      {children}
      <DialogPrimitive.Close title="Cerrar" className="absolute right-3 top-3 rounded-sm opacity-60 ring-offset-background transition-opacity hover:opacity-100 focus:outline-none focus:ring-2 focus:ring-ring movil:right-1 movil:top-[max(0.25rem,env(safe-area-inset-top))] movil:flex movil:h-11 movil:w-11 movil:items-center movil:justify-center movil:opacity-80">
        <X className="h-4 w-4 movil:h-5 movil:w-5" />
        <span className="sr-only">Cerrar</span>
      </DialogPrimitive.Close>
    </DialogPrimitive.Content>
  </DialogPortal>
))
DialogContent.displayName = DialogPrimitive.Content.displayName

function DialogHeader({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn('flex flex-col gap-1', className)} {...props} />
}

function DialogFooter({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  // En el celular (< 640 px) los botones van uno debajo del otro, a todo el
  // ancho, con el principal (el último) arriba, al alcance del pulgar.
  return <div className={cn('flex flex-row justify-end gap-2 pt-2 celu:flex-col-reverse celu:items-stretch', className)} {...props} />
}

const DialogTitle = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Title>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Title>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Title
    ref={ref}
    className={cn('text-base font-semibold leading-none tracking-tight', className)}
    {...props}
  />
))
DialogTitle.displayName = DialogPrimitive.Title.displayName

const DialogDescription = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Description>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Description>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Description ref={ref} className={cn('text-sm text-muted-foreground', className)} {...props} />
))
DialogDescription.displayName = DialogPrimitive.Description.displayName

export {
  Dialog,
  DialogPortal,
  DialogOverlay,
  DialogClose,
  DialogTrigger,
  DialogContent,
  DialogHeader,
  DialogFooter,
  DialogTitle,
  DialogDescription,
}
