import { type tickets, type ticketWaitEstimateSnapshots } from '../../../database/schema.js';
import { observeInitialWait } from './waitTimeEvaluation.js';
import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

type ExportTicket = typeof tickets.$inferSelect;
type ExportSnapshot = typeof ticketWaitEstimateSnapshots.$inferSelect;

// Windows ignores POSIX modes. Create the directory with a protected ACL
// from the outset and refuse an existing shared directory without changing it.
function prepareWindowsExports(root: string) {
    const powershell = join(
        process.env.SystemRoot ?? 'C:\\Windows',
        'System32',
        'WindowsPowerShell',
        'v1.0',
        'powershell.exe',
    );
    execFileSync(
        powershell,
        [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            `
        $ErrorActionPreference = 'Stop'
        $path = [IO.Path]::Combine([Environment]::CurrentDirectory, 'exports')
        $me = [Security.Principal.WindowsIdentity]::GetCurrent().User
        $acl = [Security.AccessControl.DirectorySecurity]::new()
        $acl.SetOwner($me)
        $acl.SetAccessRuleProtection($true, $false)
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
            $me, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
        $dir = [IO.Directory]::CreateDirectory($path, $acl)
        if ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Reparse point' }
        $actual = $dir.GetAccessControl()
        $sid = [Security.Principal.SecurityIdentifier]
        $rules = $actual.GetAccessRules($true, $true, $sid)
        if (!$actual.AreAccessRulesProtected -or $actual.GetOwner($sid) -ne $me -or
            $rules.Count -ne 1 -or $rules[0].IdentityReference -ne $me -or
            !($rules[0].InheritanceFlags -band [Security.AccessControl.InheritanceFlags]::ObjectInherit)) {
            throw 'Wait exports require an owner-only directory.'
        }
    `,
        ],
        { cwd: root, windowsHide: true, timeout: 15000 },
    );
}

export function writeWaitObservationsCsv(csv: string, root = process.cwd()) {
    const directory = join(root, 'exports');
    if (process.platform === 'win32') prepareWindowsExports(root);
    else mkdirSync(directory, { recursive: true, mode: 0o700 });
    const stat = lstatSync(directory);
    if (
        !stat.isDirectory() ||
        stat.isSymbolicLink() ||
        (process.platform !== 'win32' &&
            (stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0))
    )
        throw new Error('Wait exports require a private, owner-only exports directory.');
    const file = join(directory, `wait-observations-${Date.now()}-${randomUUID()}.csv`);
    writeFileSync(file, csv, { flag: 'wx', mode: 0o600 });
    return file;
}

function csvCell(value: string | number | boolean | null | undefined) {
    const text = String(value ?? '');
    // Quoting alone does not stop spreadsheet software from evaluating a formula.
    const prefix = typeof value === 'string' && /^\s*[=+@-]/u.test(text) ? "'" : '';
    return '"' + prefix + text.replaceAll('"', '""') + '"';
}

export function formatWaitObservationsCsv(
    rows: ExportTicket[],
    snapshots: ExportSnapshot[],
    asOf: Date,
): string {
    const grouped = new Map<number, ExportSnapshot[]>();
    for (const snapshot of snapshots) {
        const group = grouped.get(snapshot.ticketId) ?? [];
        group.push(snapshot);
        grouped.set(snapshot.ticketId, group);
    }
    const lines: string[] = [];
    const csv = (values: (string | number | boolean | null | undefined)[]) =>
        values.map(csvCell).join(',');
    const iso = (date: Date | null) => date?.toISOString() ?? '';
    lines.push(
        csv([
            'exported_at_utc',
            'ticket_id',
            'ticket_status',
            'ticket_option',
            'ticket_created_at_utc',
            'first_response_at_utc',
            'closed_at_utc',
            'deleted_at_utc',
            'requester_unavailable_at_utc',
            'initial_wait_outcome',
            'outcome_source',
            'wait_ended_at_utc',
            'observed_wait_ms',
            'actual_first_response_ms',
            'snapshot_id',
            'model_version',
            'estimated_ms',
            'snapshot_created_at_utc',
            'forecast_before_outcome',
            'unanswered_tickets_at_creation',
            'staff_capacity_at_creation',
            'factor_details_json',
        ]),
    );
    for (const row of rows) {
        const outcome = observeInitialWait(row, asOf);
        for (const snapshot of grouped.get(row.id) ?? [null]) {
            lines.push(
                csv([
                    iso(asOf),
                    row.id,
                    row.status,
                    row.optionId,
                    iso(row.createdAt),
                    iso(row.firstResponseAt),
                    iso(row.closedAt),
                    iso(row.deletedAt),
                    iso(row.requesterUnavailableAt),
                    outcome.outcome,
                    outcome.source,
                    iso(outcome.endedAt),
                    outcome.observedMs,
                    outcome.outcome === 'responded' ? outcome.observedMs : null,
                    snapshot?.id,
                    snapshot?.modelVersion,
                    snapshot?.estimatedMs,
                    iso(snapshot?.createdAt ?? null),
                    snapshot
                        ? snapshot.createdAt >= row.createdAt &&
                          snapshot.createdAt < (outcome.endedAt ?? asOf)
                        : null,
                    row.unansweredTicketsAtCreation,
                    row.staffCapacityAtCreation,
                    snapshot ? JSON.stringify(snapshot.factorDetails) : null,
                ]),
            );
        }
    }

    return lines.join('\n') + '\n';
}
