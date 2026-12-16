import { NextRequest, NextResponse } from "next/server"
import { authorizeCronRequest, guardCronExecution } from "@/lib/ops/cron-auth"
import { isPhase227Enabled, phase227RollbackNote } from "@/lib/backup-shipping"
import { runScheduledBackup } from "@/lib/backup-scheduler"
import { BackupError } from "@/lib/backup-snapshot"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

export async function GET(req: NextRequest) {
  const unauthorized = authorizeCronRequest(req)
  if (unauthorized) return unauthorized

  if (!isPhase227Enabled()) {
    return NextResponse.json(
      { error: `Scheduled off-box backups disabled (phase-227 flag off). ${phase227RollbackNote()}`, code: "FLAG_DISABLED" },
      { status: 404 },
    )
  }

  const fenced = await guardCronExecution()
  if (fenced) return fenced

  try {
    const result = await runScheduledBackup()
    return NextResponse.json({
      ok: true,
      result,
      timestamp: new Date().toISOString(),
    })
  } catch (error) {
    if (error instanceof BackupError) {
      return NextResponse.json({ error: error.message, code: error.code }, { status: 400 })
    }
    const msg = error instanceof Error ? error.message : String(error)
    return NextResponse.json({ error: msg, code: "BACKUP_FAILED" }, { status: 500 })
  }
}
