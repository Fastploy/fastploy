package runtime

import (
	"strings"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

// PostgresWorkload is a Continuous PostgreSQL database's fenceable workload, named by its App: the Replica of role
// APP of that App is the database the lease fences.
func PostgresWorkload(app string) string { return "postgres:" + app }

// VolumeWorkload is a volume's fenceable workload, named by its image: a probe's answer names it when the volume was
// restored on another Server while this one was away.
func VolumeWorkload(volume string) string { return "volume:" + volume }

// Fences is what the reconciler asks of the Server's lease (Lease).
type Fences interface {
	// Allowed says whether a fenceable workload may run now.
	Allowed(workload string) bool
	// Fenced is each fenced workload and why.
	Fenced() map[string]string
	// Heard says whether the Server heard, in this boot, what Fastploy holds now.
	Heard() bool
}

// fenceView is the lease's word on a document's Replicas, read once per pass before the reconciler takes its lock:
// the lease reads the applied document's ownership through the reconciler.
type fenceView struct {
	// postgres are the Continuous PostgreSQL workloads the document owns that may not run, and why.
	postgres map[string]string
	fenced   map[string]string
	heard    bool
}

func (r *Reconciler) fenceView() fenceView {
	view := fenceView{postgres: map[string]string{}, fenced: map[string]string{}, heard: true}
	if r.Fences == nil {
		return view
	}
	_, ownership := r.Ownership()
	view.fenced = r.Fences.Fenced()
	view.heard = r.Fences.Heard()
	for _, entry := range ownership {
		if strings.HasPrefix(entry.Workload, PostgresWorkload("")) && !r.Fences.Allowed(entry.Workload) {
			reason := view.fenced[entry.Workload]
			if reason == "" {
				reason = "this Server does not hold it at its latest epoch"
			}
			view.postgres[entry.Workload] = reason
		}
	}
	return view
}

// of is why the Replica may not run now, or "" when it may:
//   - the App's Continuous PostgreSQL is fenced: it stops with its stop signal (PostgreSQL's fast
//     shutdown) within G, then SIGKILL, and starts again only once a renewal lets it;
//   - a volume it binds moved to another Server while this one was away: that copy is never started or mounted;
//   - it binds a volume and the Server has not heard yet in this boot whether one did.
func (v fenceView) of(replica v1.Replica) string {
	if replica.State == v1.ReplicaStop {
		return ""
	}
	if replica.Role == v1.RoleApp {
		if reason, fenced := v.postgres[PostgresWorkload(replica.App)]; fenced {
			return "The database is fenced: " + reason + "."
		}
	}
	for _, volume := range replica.Spec.Volumes {
		if reason, moved := v.fenced[VolumeWorkload(volume.Volume)]; moved {
			return "Its volume was restored on another Server, so this copy stays stopped: " + reason + "."
		}
	}
	if len(replica.Spec.Volumes) > 0 && !v.heard {
		return "Waiting to hear from Fastploy or another Server before starting what keeps data here."
	}
	return ""
}

// stopGrace is how long a container gets after its stop signal: its grace period, and at most G once it is fenced.
func (r *Reconciler) stopGrace(spec v1.RuntimeSpec, fenced bool) time.Duration {
	grace := seconds(spec.GracePeriodSeconds)
	if fenced {
		grace = min(grace, durationOr(r.FenceGrace, FenceGrace))
	}
	return grace
}

// Kick wakes the reconciler, as when the lease fenced a workload or let one run again.
func (r *Reconciler) Kick() {
	r.init()
	for _, wake := range []chan struct{}{r.fencing, r.kick} {
		select {
		case wake <- struct{}{}:
		default:
		}
	}
}
