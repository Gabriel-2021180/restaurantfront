import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ArrowRightLeft, ChevronRight, LoaderCircle } from 'lucide-react'
import { toast } from 'sonner'
import { confirm } from '@/components/feedback/confirm'
import { ResponsivePanel } from '@/components/layout/ResponsivePanel'
import { ErrorState } from '@/components/page'
import { Button } from '@/components/ui/button'
import { getErrorMessage } from '@/lib/api/client'
import { useTransferOptions, useTransferOrder, type TransferOption } from './api'

/** Ceder la mesa a otro mesero: la cuenta sigue igual, solo cambia quién la atiende. */
export function TransferTable({ orderId, place, onDone }: { orderId: string; place: string; onDone: (to: TransferOption) => void }) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const options = useTransferOptions(orderId, open)
  const transfer = useTransferOrder(orderId)

  async function choose(to: TransferOption) {
    if (transfer.isPending) return
    const name = `${to.first_names} ${to.last_names}`.trim()
    const ok = await confirm({
      title: t('order.transferConfirmTitle', { place, name }),
      description: t('order.transferConfirmText', { name }),
      confirmText: t('order.transfer'),
    })
    if (!ok) return
    transfer.mutate(to.id, {
      onSuccess: () => {
        setOpen(false)
        toast.success(t('order.transferred', { place, name }))
        onDone(to)
      },
      onError: (err) => toast.error(getErrorMessage(err)),
    })
  }

  return (
    <>
      <Button variant="outline" onClick={() => setOpen(true)} aria-label={t('order.transfer')}>
        <ArrowRightLeft /> <span className="max-sm:sr-only">{t('order.transfer')}</span>
      </Button>
      <ResponsivePanel open={open} onOpenChange={(o) => !transfer.isPending && setOpen(o)} title={t('order.transferTitle', { place })} description={t('order.transferHint')}>
        {options.isError ? (
          <ErrorState error={options.error} onRetry={() => void options.refetch()} className="py-6" />
        ) : !options.data ? (
          <div className="grid place-items-center py-10">
            <LoaderCircle className="size-5 animate-spin text-muted-foreground" />
          </div>
        ) : options.data.length === 0 ? (
          <p className="py-6 text-sm text-muted-foreground">{t('order.transferEmpty')}</p>
        ) : (
          <ul className="divide-y rounded-lg border">
            {options.data.map((o) => (
              <li key={o.id}>
                <button
                  type="button"
                  disabled={transfer.isPending}
                  onClick={() => void choose(o)}
                  className="flex min-h-14 w-full cursor-pointer items-center gap-3 px-4 py-2.5 text-left transition-colors hover:bg-secondary disabled:opacity-60"
                >
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium">{`${o.first_names} ${o.last_names}`.trim()}</span>
                    <span className="block truncate text-[13px] text-muted-foreground">
                      {o.role_name} · {t('order.transferTables', { count: o.open_tables })}
                    </span>
                  </span>
                  {transfer.isPending && transfer.variables === o.id ? <LoaderCircle className="size-4 animate-spin" /> : <ChevronRight className="size-4 text-muted-foreground" />}
                </button>
              </li>
            ))}
          </ul>
        )}
      </ResponsivePanel>
    </>
  )
}
