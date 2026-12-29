import type { ChatMode, Course, ProcedureRecord } from "@study-agent/shared";

export function filterSelectableProcedures(
  procedures: readonly ProcedureRecord[],
  mode: ChatMode,
  courseDomain?: Course["domain"] | null,
): ProcedureRecord[] {
  return procedures.filter((proc) => {
    if (proc.enabled === false) return false;
    if (proc.modes && !proc.modes.includes(mode)) return false;
    if (courseDomain && proc.scope !== "global" && proc.scope !== courseDomain) {
      return false;
    }
    return true;
  });
}
