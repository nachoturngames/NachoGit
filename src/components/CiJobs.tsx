import { openUrl } from "@tauri-apps/plugin-opener";
import { useEffect, useState, useSyncExternalStore } from "react";
import { logError } from "../api";
import { hideSignIn, useSignInHidden } from "../lib/account";
import { JOB_LABEL, jobCounts, jobDuration, type CiFeed } from "../lib/ci";
import type { AccountPage, CiJob, CiJobs as Jobs, JobState } from "../types";
import { Icon } from "./Icon";

/** How many jobs to list before the rest wait behind a button. */
const SHORT_LIST = 6;

const OFFER: Record<AccountPage, string> = {
  github: "Sign in to GitHub",
  gitlab: "Sign in to GitLab",
  token: "Add a new GitLab token",
};

interface Props {
  ci: CiFeed;
  id: string;
  onSignIn: (page: AccountPage) => void;
}

/**
 * The CI jobs that ran on a commit, with links to their logs. Shows nothing if none did, or an offer to sign in
 * if that's what it takes to know.
 */
export function CiJobs({ ci, id, onSignIn }: Props) {
  const state = useSyncExternalStore(ci.subscribe, () => ci.state(id));
  const list = useSyncExternalStore(ci.subscribe, () => ci.jobs(id));
  const wantsSignIn = useSyncExternalStore(ci.subscribe, () => ci.wantsSignIn());
  const signInHidden = useSignInHidden();
  useEffect(() => ci.openJobs(id), [ci, id]);

  // "none" is only what the remotes with an account say.
  if ((state === undefined || state === "none") && wantsSignIn && !signInHidden) {
    return (
      <section className="ci-jobs" aria-label="CI jobs">
        <h2>CI</h2>
        <p className="muted">
          <button className="link" onClick={() => onSignIn(wantsSignIn)}>
            {OFFER[wantsSignIn]}
          </button>{" "}
          to see how CI went ·{" "}
          <button className="link" onClick={hideSignIn} title="You can still sign in from the settings">
            Hide
          </button>
        </p>
      </section>
    );
  }
  if (state !== "passed" && state !== "pending" && state !== "failed") return null;
  return <JobList list={list} />;
}

/** The jobs in `list`; undefined while they're being asked for. */
export function JobList({ list }: { list: Jobs | undefined }) {
  const [showAll, setShowAll] = useState(false);
  const jobs = list?.jobs ?? [];
  // Not a button for just one more.
  const shown = showAll || jobs.length <= SHORT_LIST + 1 ? jobs : jobs.slice(0, SHORT_LIST);
  return (
    <section className="ci-jobs" aria-label="CI jobs">
      <h2>
        CI
        {jobs.length > 0 && <span className="muted"> · {jobCounts(jobs)}</span>}
      </h2>
      {jobs.length === 0 && <p className="muted">{whyEmpty(list)}</p>}
      <ul className="file-list">
        {shown.map((job) => (
          <Job
            key={JSON.stringify([job.project, job.group, job.name])}
            job={job}
            project={jobs.some((j) => j.project !== job.project) ? job.project : null}
          />
        ))}
      </ul>
      {shown.length < jobs.length && (
        <button className="link ci-more" onClick={() => setShowAll(true)}>
          Show {jobs.length - shown.length} more
        </button>
      )}
      {jobs.length > 0 && shown.length === jobs.length && (list?.more || list?.retryIn != null) && (
        <p className="muted">
          {list.retryIn != null ? "Some jobs may be missing." : "There are more jobs than these."}
        </p>
      )}
    </section>
  );
}

function whyEmpty(list: Jobs | undefined): string {
  if (!list) return "Loading…";
  return list.retryIn === null ? "No jobs are listed for this commit." : "Can't get the jobs right now.";
}

/** `project` says where the job ran, when that isn't the same for all of them. */
function Job({ job, project }: { job: CiJob; project: string | null }) {
  const { url } = job;
  const details = [JOB_LABEL[job.state], job.group, project, job.note].filter(Boolean).join(" · ");
  return (
    <li>
      <button
        className="ci-job"
        disabled={url === null}
        title={`${job.name}\n${details}${url ? "\nClick to open its log" : ""}`}
        onClick={() => url && openUrl(url).catch((e) => logError(`Couldn't open ${url}: ${e}`))}
      >
        <JobMark state={job.state} />
        <span className="ci-job-name">{job.name}</span>
        {job.group && <span className="ci-job-group">{job.group}</span>}
        <span className="ci-job-time">{jobDuration(job) ?? (job.state === "passed" ? "" : JOB_LABEL[job.state])}</span>
      </button>
    </li>
  );
}

function JobMark({ state }: { state: JobState }) {
  const icon = state === "passed" ? "check" : state === "failed" || state === "warned" ? "cross" : null;
  return (
    <span className={`ci-mark ${state}`} role="img" aria-label={JOB_LABEL[state]}>
      {icon && <Icon name={icon} size={12} strokeWidth={3} />}
    </span>
  );
}
