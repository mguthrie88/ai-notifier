import { Cron } from 'croner';

// Latest scheduled time in (after, now], or null.
export function latestDue(schedule, after, now) {
  const cron = new Cron(schedule, { paused: true });
  let due = null;
  let t = cron.nextRun(after);
  for (let i = 0; t && t <= now && i < 10000; i++) {
    due = t;
    t = cron.nextRun(t);
  }
  return due;
}

export class Scheduler {
  constructor({ store, getJobs, runJob, log = console.log, intervalMs = 30_000 }) {
    Object.assign(this, { store, getJobs, runJob, log, intervalMs });
  }

  start() {
    this.tick();
    this.timer = setInterval(() => this.tick(), this.intervalMs);
  }

  stop() { clearInterval(this.timer); }

  tick(now = new Date()) {
    for (const job of this.getJobs().values()) {
      if (!job.enabled || !job.schedule) continue;
      const last = this.store.getLastTick(job.id);
      this.store.setLastTick(job.id, now.toISOString());
      if (!last) continue;
      const due = latestDue(job.schedule, new Date(last), now);
      if (!due) continue;
      const lateMs = now - due;
      if (lateMs > job.catchupHours * 3600_000) {
        this.log(`[scheduler] ${job.id}: skipped run due ${due.toISOString()} (missed by more than ${job.catchupHours}h)`);
        continue;
      }
      this.runJob(job.id, lateMs > 120_000 ? 'catch-up' : 'schedule');
    }
  }
}
