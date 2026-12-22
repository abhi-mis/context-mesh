/** What the team sees of someone's current work, if they agreed to share it. */
export interface WorkingActivity {
  readonly agents: readonly string[];
  readonly branch: string | null;
  readonly files: readonly string[];
}
