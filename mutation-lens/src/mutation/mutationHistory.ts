import type { MutationProposal, MutationScope, ValidatedMutation } from '../model/mutationProposal';
import type { ModelRunDetails } from '../model/runDiagnostics';
import type { ReportedTestResult } from '../testing/testReport';

type TestedMutation = Exclude<ReportedTestResult, { status: 'interrupted' }>;

interface MutationRecord {
  scope: MutationScope;
  proposal: ValidatedMutation;
  command: string;
  baseline: ReportedTestResult;
  mutant: TestedMutation;
  modelSummary: string;
  modelDetails?: ModelRunDetails;
}

export interface MutationHistoryEntry extends MutationRecord {
  id: number;
}

export class MutationHistory {
  private readonly entries = new Map<number, MutationHistoryEntry>();
  private readonly triedByScope = new Map<string, Map<string, Pick<MutationProposal, 'before' | 'after'>>>();
  private nextId = 0;

  record(scopeKey: string, record: MutationRecord): MutationHistoryEntry {
    const entry = { ...record, id: ++this.nextId };
    this.entries.set(entry.id, entry);
    const tried = this.triedByScope.get(scopeKey) ?? new Map();
    const { editKey, before, after } = record.proposal;
    tried.set(editKey, { before, after });
    this.triedByScope.set(scopeKey, tried);
    return entry;
  }

  tried(scopeKey: string): ReadonlyMap<string, Pick<MutationProposal, 'before' | 'after'>> {
    return this.triedByScope.get(scopeKey) ?? new Map();
  }

  get(id: number): MutationHistoryEntry | undefined {
    return this.entries.get(id);
  }

  list(): MutationHistoryEntry[] {
    return [...this.entries.values()].reverse();
  }

  clear(): void {
    this.entries.clear();
    this.triedByScope.clear();
  }
}
