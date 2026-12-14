import { useRelay } from './RelayContext'
import { RelayConsole } from './RelayConsole'
import { RelayPipeline, RelayWorkflow } from './RelayCenter'
import { RelayRunDetails } from './RelayRunDetails'
import { RelayLayout } from './RelayLayout'

/* The workflow, timeline and run details share a single playback clock. */
export function RelayExecutionPage({ hidden }: { hidden: boolean }) {
  const { playing } = useRelay()
  return <RelayLayout hidden={hidden} playing={playing} console={<RelayConsole />}
    center={<><RelayWorkflow /><RelayPipeline /></>} details={<RelayRunDetails />} />
}

/* Top bar of the Execution page: left empty. Times, waiting and the Task checker
   are read from the race chart and the task table, not repeated here. */
export function RelayOverview() {
  return null
}
