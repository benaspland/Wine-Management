import { useEffect, useState } from 'react'
import type { ConsumptionLogEntry, Wine } from '../types/index'
import { useWineStore } from '../store/wineStore'
import { useToastStore } from '../store/toastStore'
import * as db from '../services/database'
import { getScheduledDeliveryDateForWine } from '../services/deliveryPlanning.service'
import { reasonVerb } from '../services/consumptionReason.service'
import { wineDisplayName } from '../services/wine.service'
import WineDetailPanel from './WineDetailPanel'
import WineForm from './WineForm'

/**
 * A wine's full detail, opened over whichever page you are on.
 *
 * The schedules list wines by name only, and finding out more meant
 * leaving for the cellar and searching. Opening the detail here
 * instead — the same panel the cellar uses, with the same actions —
 * keeps your place: back or close shuts the panel and you are where you
 * were, scrolled to the same month with the same deliveries open.
 */
export default function WineDetailOverlay({
  wineId,
  onClose,
}: {
  wineId: string
  onClose: () => void
}) {
  const allWines = useWineStore(state => state.wines)
  const loading = useWineStore(state => state.loading)
  const consumeWine = useWineStore(state => state.consumeWine)
  const undoConsume = useWineStore(state => state.undoConsume)
  const moveWineToHome = useWineStore(state => state.moveWineToHome)
  const editWineDetails = useWineStore(state => state.editWineDetails)
  const deleteWine = useWineStore(state => state.deleteWine)
  const showToast = useToastStore(state => state.show)

  const wine = allWines.find(w => w.id === wineId)
  const [log, setLog] = useState<ConsumptionLogEntry[]>([])
  const [scheduledDate, setScheduledDate] = useState<string | undefined>()
  const [editing, setEditing] = useState<Wine | null>(null)

  // Reloaded whenever the wine changes, so a bottle drunk or brought
  // home from the panel shows up in its history and delivery date
  useEffect(() => {
    let current = true
    db.getConsumptionLogByWineId(wineId).then(
      entries => current && setLog(entries),
      () => current && setLog([])
    )
    getScheduledDeliveryDateForWine(allWines, wineId).then(
      date => current && setScheduledDate(date),
      () => current && setScheduledDate(undefined)
    )
    return () => {
      current = false
    }
  }, [wineId, allWines])

  // Deleted from the panel, or gone for any other reason
  if (!wine) return null

  const label = `${wineDisplayName(wine.producer, wine.name)} ${wine.vintage}`

  const handleConsume = async (id: string) => {
    try {
      const entry = await consumeWine(id)
      showToast(`${label} ${reasonVerb(undefined)}`, {
        onUndo: async () => {
          try {
            await undoConsume(entry.id)
          } catch (error) {
            showToast(`Undo failed: ${(error as Error).message}`, { type: 'error' })
          }
        },
      })
    } catch (error) {
      showToast(`Could not consume: ${(error as Error).message}`, { type: 'error' })
    }
  }

  const handleMoveToHome = async (id: string, quantity: number) => {
    try {
      await moveWineToHome(id, quantity)
    } catch (error) {
      showToast((error as Error).message, { type: 'error' })
      return
    }
    showToast(`${quantity} ${quantity === 1 ? 'bottle' : 'bottles'} moved home`)
  }

  const handleEdit = async (updates: Partial<Wine>) => {
    await editWineDetails(wine.id, updates)
    setEditing(null)
  }

  return (
    <>
      <WineDetailPanel
        wine={wine}
        onClose={onClose}
        onConsume={handleConsume}
        onMoveToHome={handleMoveToHome}
        onEdit={setEditing}
        onDelete={deleteWine}
        isLoading={loading}
        scheduledDeliveryDate={scheduledDate}
        consumptionLog={log}
      />
      {editing && (
        <WineForm
          isOpen={true}
          onClose={() => setEditing(null)}
          onSubmit={handleEdit}
          initialWine={editing}
          isLoading={loading}
        />
      )}
    </>
  )
}
