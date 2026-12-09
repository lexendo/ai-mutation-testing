import type { ModelRunDetails } from '../model/runDiagnostics';

interface EditorSelectionPreview {
  kind: 'editor';
  id: number;
  file: string;
  firstLine: number;
  lastLine: number;
  snippet: string;
  modelAvailable: boolean;
}

export type SelectionPreview = EditorSelectionPreview | {
  kind: 'git';
  id: number;
  folder: string;
  modelAvailable: true;
};

export interface SourceLocation {
  file: string;
  line?: number;
}

export interface GitChangeFile {
  file: string;
  hunks: readonly { firstLine: number; lastLine: number; before: string; after: string }[];
}

export type GitChangesPreview =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; revision: number; files: readonly GitChangeFile[] };

interface MutationPreview extends SourceLocation {
  line: number;
  before: string;
  after: string;
}

export interface RunMessage {
  tone: 'neutral' | 'success' | 'warning' | 'error';
  text: string;
  failedTests?: readonly string[];
  failedTestLocations?: readonly (SourceLocation | null)[];
}

export type MutationMode = 'single' | 'auto';

export interface SidebarState {
  selection?: SelectionPreview;
  command: string;
  busy: boolean;
  mutationMode?: MutationMode;
  gitChanges?: GitChangesPreview;
  baseline?: RunMessage;
  selectedModel?: { id: string; name: string; vendor: string };
  model?: RunMessage;
  modelDetails?: ModelRunDetails;
  proposal?: MutationPreview & { reason: string };
  mutation?: RunMessage;
  batch?: { total: number; status: RunMessage };
  currentRunMutationIds?: readonly number[];
  mutationHistory?: readonly (MutationPreview & { id: number; outcome: 'Caught' | 'Survived' | 'Unverified' })[];
  activeMutationId?: number;
  recordedCommand?: string;
  recordedRun?: { baseline: RunMessage; model: RunMessage; modelDetails?: ModelRunDetails };
  canSuggestTest?: boolean;
  suggestedTest?: SourceLocation & { code: string };
  suggestionStatus?: RunMessage;
  canAddTest?: boolean;
  notice?: string;
}

export type SidebarRequest =
  | { type: 'ready' }
  | { type: 'select-git-changes' }
  | { type: 'choose-model' }
  | { type: 'reset-history'; selectionId: number }
  | { type: 'toggle-mutation' | 'suggest-test' | 'add-test'; selectionId: number; mutationId: number }
  | ({ type: 'open-location'; selectionId: number } & SourceLocation)
  | { type: 'save-test-command'; command: string; selectionId: number }
  | { type: 'run'; command: string; selectionId: number; mutationMode?: MutationMode }
  | { type: 'cancel' };

