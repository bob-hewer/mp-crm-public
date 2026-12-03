import { cloneJson } from '@core/value/clone-json';
import { type ConfigurationBundle, type PreparedPlan } from './contracts';
import { rebaseConfiguration } from './configuration-rebase';
import { ConfigurationSnapshots, sameConfiguration } from './configuration-snapshot';
export class DraftConflictError extends Error {
  constructor() {
    super('planStale');
  }
}
/** Pure publication state machine; server revisions and draft identity are both fenced. */
export class DraftSession {
  private readonly snapshots = new ConfigurationSnapshots();
  private baseline: ConfigurationBundle;
  private changed = false;
  private value: ConfigurationBundle;
  private prepared?: {
    plan: PreparedPlan;
    source: ConfigurationBundle;
  };
  constructor(
    public readonly revision: string,
    bundle: ConfigurationBundle,
  ) {
    this.value = this.snapshots.copy(bundle);
    this.baseline = this.value;
  }
  get published(): ConfigurationBundle {
    return this.baseline;
  }
  get dirty(): boolean {
    return this.changed;
  }
  get bundle(): ConfigurationBundle {
    return cloneJson(this.value);
  }
  get snapshot(): ConfigurationBundle {
    return this.value;
  }
  rebase(revision: string, remote: ConfigurationBundle) {
    const merged = rebaseConfiguration(this.baseline, this.value, remote);
    const session = new DraftSession(revision, remote);
    session.change(merged.bundle);
    return { session, conflicts: merged.conflicts };
  }
  get plan(): PreparedPlan | undefined {
    return this.prepared?.plan;
  }
  change(bundle: ConfigurationBundle): void {
    this.value = this.snapshots.copy(bundle);
    this.changed = !sameConfiguration(this.baseline, this.value);
    this.prepared = undefined;
  }
  remember(plan: PreparedPlan, source: ConfigurationBundle): void {
    if (plan.baseRevision !== this.revision || !sameConfiguration(source, this.value))
      throw new DraftConflictError();
    this.prepared = { plan: cloneJson(plan), source: this.value };
  }
  publication(): {
    bundle: ConfigurationBundle;
    revision: string;
    digest: string;
  } {
    if (!this.prepared || this.prepared.source !== this.value) throw new DraftConflictError();
    return {
      bundle: cloneJson(this.value),
      revision: this.revision,
      digest: this.prepared.plan.sourceDigest,
    };
  }
}
