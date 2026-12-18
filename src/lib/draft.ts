/** A commit message being written, kept by App so it survives selecting other rows. */
export interface CommitDraft {
  summary: string;
  description: string;
  amend: boolean;
  /** The HEAD message loaded for amending, to tell whether the user has edited it. */
  amendSource: string | null;
  /**
   * The template message it was started from, once it was; the user may have cleared it since. Empty when
   * the user wrote before a template could start it, so none does.
   */
  template?: string;
}

export const EMPTY_DRAFT: CommitDraft = { summary: "", description: "", amend: false, amendSource: null };

/** The commit message a draft makes: summary, a blank line, then the description. */
export function draftMessage(d: CommitDraft): string {
  return [d.summary.trim(), d.description.trim()].filter(Boolean).join("\n\n");
}

/** Turns amend off. A prefilled message the user hasn't edited goes with it. */
export function withoutAmend(d: CommitDraft): CommitDraft {
  if (d.amendSource !== null && draftMessage(d) === d.amendSource.trim()) return EMPTY_DRAFT;
  return { ...d, amend: false, amendSource: null };
}

/** A draft started from a commit message template: its first line is the summary. */
export function fromTemplate(text: string): CommitDraft {
  const [first, ...rest] = text.split("\n");
  return { ...EMPTY_DRAFT, summary: first, description: rest.join("\n").replace(/^\n+/, ""), template: text };
}

/** Whether a draft is still just its template, which git wouldn't commit either. */
export function isUntouchedTemplate(d: CommitDraft): boolean {
  return !!d.template && draftMessage(d) === draftMessage(fromTemplate(d.template));
}
