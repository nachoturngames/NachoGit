import { openUrl } from "@tauri-apps/plugin-opener";
import { useEffect, useState, useSyncExternalStore } from "react";
import { logError } from "../api";
import { JOB_LABEL, jobCounts, jobDuration, type CiFeed } from "../lib/ci";
import type { CiJob, JobState } from "../types";
import { Icon } from "./Icon";

/** How many jobs to list before the rest wait behind a button. */
const SHORT_LIST = 6;

/** The CI jobs that ran on a commit, with links to their logs. Shows nothing if none did. */
export function CiJobs({ ci, id }: { ci: CiFeed; id: string }) {
  const state = useSyncExternalStore(ci.subscribe, () => ci.state(id));
  const list = useSyncExternalStore(ci.subscribe, () => ci.jobs(id));
  const [showAll, setShowAll] = useState(false);
  useEffect(() => ci.openJobs(id), [ci, id]);

  if (state !== "passed" && state !== "pending" && state !== "failed") return null;
  const jobs = list?.jobs ?? [];
  // Not a button for just one more.
  const shown = showAll || jobs.length <= SHORT_LIST + 1 ? jobs : jobs.slice(0, SHORT_LIST);
  return (
    <section className="ci-jobs" aria-label="CI jobs">
      <h2>
        CI
        {jobs.length > 0 && <span className="muted"> · {jobCounts(jobs)}</span>}
      </h2>
      {jobs.length === 0 && (
        <p className="muted">{list?.retryIn != null ? "Can't get the jobs right now." : "Loading…"}</p>
      )}
      <ul className="file-list">
        {shown.map((job) => (
          <Job key={`${job.group}/${job.name}`} job={job} />
        ))}
      </ul>
      {shown.length < jobs.length && (
        <button className="link ci-more" onClick={() => setShowAll(true)}>
          Show {jobs.length - shown.length} more
        </button>
      )}
      {list?.more && shown.length === jobs.length && <p className="muted">There are more jobs than these.</p>}
    </section>
  );
}

function Job({ job }: { job: CiJob }) {
  const { url } = job;
  const details = [JOB_LABEL[job.state], job.group, job.note].filter(Boolean).join(" · ");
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
