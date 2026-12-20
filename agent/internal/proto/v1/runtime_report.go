package v1

import "time"

// The kinds of report.runtime.
const (
	RuntimeReportEvents    = "events"
	RuntimeReportSnapshot  = "snapshot"
	RuntimeReportHeartbeat = "heartbeat"
)

// RuntimeReport is POST /v1/reports/runtime, signed (report.runtime.events.json, report.runtime.snapshot.json,
// report.runtime.heartbeat.json): what the Agent observed of its containers, from its event journal. Epoch names the
// journal; Sequence is, for events, the last event's sequence, for a snapshot the sequence it stands at, and for a
// heartbeat the last sequence the journal holds. Digest is the SHA-256 of the journal's state at Sequence
// (runtime.Digest). Events carry the batch, in order, and Containers the snapshot; both are empty in the other kinds.
// Lease and CronRuns are the heartbeat's alone; null and empty in the other kinds.
type RuntimeReport struct {
	Kind       string            `json:"kind"`
	Epoch      string            `json:"epoch"`
	Sequence   int64             `json:"sequence"`
	SentAt     time.Time         `json:"sentAt"`
	Healthy    bool              `json:"healthy"`
	Pressure   RuntimePressure   `json:"pressure"`
	Digest     string            `json:"digest"`
	Revisions  RuntimeRevisions  `json:"revisions"`
	Events     []RuntimeEvent    `json:"events"`
	Containers []ContainerStatus `json:"containers"`
	Lease      *LeaseReport      `json:"lease"`
	CronRuns   []CronRun         `json:"cronRuns"`
}

// The states of a CronRun.
const (
	CronRunRunning   = "RUNNING"
	CronRunSucceeded = "SUCCEEDED"
	CronRunFailed    = "FAILED"
	CronRunSkipped   = "SKIPPED"
)

// CronRun is the latest state of a Run the Agent's own schedule started or skipped, which a heartbeat
// carries until the control plane took it: it records each in one transaction with the heartbeat, by ID, so a Run sent
// twice is still one. Epoch is the job's ownership epoch when it fell due. A SKIPPED record stands for Skipped due
// times from DueAt on, and Error says why; a RUNNING one has started; a SUCCEEDED or FAILED one ended, ExitCode null
// when its command never ran. Address is its container's once it started: the control plane puts it in net.config, so
// the other Servers admit its connections; it is left out until then, so an Agent reads the cron.json of the Agent
// before it. Cancelled says a task.cancel that named it stopped it, Fenced that the Server's lease did, and Lost that
// the Agent found no container of it after a restart, so how it ended is unknown.
type CronRun struct {
	ID             string     `json:"id"`
	Job            string     `json:"job"`
	App            string     `json:"app"`
	Epoch          int64      `json:"epoch"`
	Command        string     `json:"command"`
	DueAt          time.Time  `json:"dueAt"`
	State          string     `json:"state"`
	Skipped        int        `json:"skipped"`
	StartedAt      *time.Time `json:"startedAt"`
	Address        *string    `json:"address,omitempty"`
	FinishedAt     *time.Time `json:"finishedAt"`
	TimeoutSeconds int        `json:"timeoutSeconds"`
	ExitCode       *int       `json:"exitCode"`
	OOMKilled      bool       `json:"oomKilled"`
	TimedOut       bool       `json:"timedOut"`
	Cancelled      bool       `json:"cancelled"`
	Fenced         bool       `json:"fenced"`
	Lost           bool       `json:"lost"`
	Error          *string    `json:"error"`
}

// LeaseReport is what a heartbeat tells the control plane about the Server's lease. WatchingMs is how long the Agent
// has kept its contacts, on CLOCK_BOOTTIME; each contact is a member of the takeover set and the age of its last probe
// or probe answer on the same clock, null when none came within WatchingMs. The control plane turns an age into a time
// on the database's clock: the report's arrival less the age, never earlier than the real contact. Epochs are the
// highest ownership epochs the Agent has seen, each Held when the Server owns that workload at it. Generation is the
// applied workloads document's (0 before the first): a control plane restored from an earlier point takes it, and the
// epochs, before it sends this Server another document.
type LeaseReport struct {
	WatchingMs int64          `json:"watchingMs"`
	Contacts   []LeaseContact `json:"contacts"`
	Epochs     []LeaseEpoch   `json:"epochs"`
	Generation int64          `json:"generation"`
}

// LeaseContact is the age of a takeover-set member's last contact, in milliseconds, or null.
type LeaseContact struct {
	Server string `json:"server"`
	AgeMs  *int64 `json:"ageMs"`
}

// LeaseEpoch is the highest ownership epoch the Agent has seen of a fenceable workload ("cron:<id>",
// "postgres:<id>", "volume:<id>"), and whether this Server holds it.
type LeaseEpoch struct {
	Workload string `json:"workload"`
	Epoch    int64  `json:"epoch"`
	Held     bool   `json:"held"`
}

// RuntimePressure is what the Server runs short of, at the usual eviction thresholds: memory when under 100 MiB is
// available, disk when the filesystem holding /var/lib/fastploy has under 10% free, PIDs when over 90% of pid_max are
// taken. A reading that fails counts as no pressure.
type RuntimePressure struct {
	Memory bool `json:"memory"`
	Disk   bool `json:"disk"`
	PIDs   bool `json:"pids"`
}

// RuntimeRevisions are the revisions of the desired-state documents the Agent applied, null before the first.
type RuntimeRevisions struct {
	Workloads *string `json:"workloads"`
}

// RuntimeEvent is one change of a Replica's container, the latest of those within the coalescing window: its state
// then, or null once the container is gone because its Replica left the workloads document.
type RuntimeEvent struct {
	Sequence  int64            `json:"sequence"`
	At        time.Time        `json:"at"`
	Replica   string           `json:"replica"`
	Container *ContainerStatus `json:"container"`
}

// RuntimeRecorded is the control plane's answer to report.runtime (report.runtime.answer.json): the sequence it holds
// for the epoch, and whether the Agent should send a snapshot, as after a heartbeat whose digest differs. A gap or an
// epoch it does not hold answers 409 instead, and the Agent sends a snapshot. Lease renews the Server's lease in the
// answer to a heartbeat, and is null in every other answer.
type RuntimeRecorded struct {
	Sequence int64        `json:"sequence"`
	Snapshot bool         `json:"snapshot"`
	Lease    *LeaseAnswer `json:"lease"`
}

// LeaseAnswer is a renewal: the Server's current workloads revision (null before it has one) and the epoch of every
// fenceable workload it owns. A fenced workload starts again only once the Agent applied that revision and found the
// workload in it at an epoch no lower than any it has seen.
type LeaseAnswer struct {
	Revision *string          `json:"revision"`
	Epochs   []OwnershipEpoch `json:"epochs"`
}
