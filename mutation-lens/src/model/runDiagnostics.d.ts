export interface MutationBlockDetails {
  id: number;
  file: string;
  context: 'function' | 'statement' | 'fragment';
  includesSignature: boolean;
  ranges: readonly { firstLine: number; lastLine: number }[];
}

export interface ModelRunDetails {
  batchBlockIds: readonly (readonly number[])[];
  blocks: readonly MutationBlockDetails[];
  testFiles: number;
  requests: number;
  rankingRequests: number;
  retries: number;
  selected: number;
  skipped: boolean;
}
