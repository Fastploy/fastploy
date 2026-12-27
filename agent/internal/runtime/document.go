package runtime

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"

	"golang.org/x/sys/unix"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/statefile"
)

var (
	replicaID = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,62}$`)
	byDigest  = regexp.MustCompile(`^[^\s@]+@sha256:[a-f0-9]{64}$`)
	// LeaseWorkload is a fenceable workload's name, as the control plane writes it.
	LeaseWorkload = regexp.MustCompile(`^(cron|postgres|volume):[A-Za-z0-9_-]{1,64}$`)
)

// defaultPids is pids.max for a container whose spec names none.
const defaultPids = 4096

// openFiles is every container's RLIMIT_NOFILE, soft and hard: Docker's default, where containerd's spec allows 1024.
const openFiles = 1048576

// Applied is the workloads document as the Agent keeps it: the revision and the document.
type Applied struct {
	Revision string              `json:"revision"`
	Document v1.WorkloadsDesired `json:"document"`
}

// Store keeps the applied document in Directory/desired.json, 0600, so a boot runs it without the control plane.
type Store struct {
	Directory string
}

// SystemStore is the running Server's.
func SystemStore() Store {
	return Store{Directory: "/var/lib/fastploy/workloads"}
}

// Path is the document's file.
func (s Store) Path() string { return filepath.Join(s.Directory, "desired.json") }

// Load reads the applied document, or nil before the first one. One it cannot read is statefile.ErrDamaged.
func (s Store) Load() (*Applied, error) {
	data, err := os.ReadFile(s.Path())
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var applied Applied
	if err := v1.Decode(data, &applied); err != nil {
		return nil, statefile.Damaged(s.Path(), err)
	}
	if err := Validate(applied.Document); err != nil {
		return nil, statefile.Damaged(s.Path(), err)
	}
	return &applied, nil
}

// Save writes the document to a temporary file beside it, synced, then renames it into place, so a crash leaves the
// old document or the new one.
func (s Store) Save(applied Applied) error {
	if applied.Document.Ownership == nil {
		applied.Document.Ownership = []v1.OwnershipEpoch{}
	}
	if applied.Document.CronJobs == nil {
		applied.Document.CronJobs = []v1.CronJob{}
	}
	data, err := v1.Encode(applied)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(s.Directory, 0o700); err != nil {
		return err
	}
	return statefile.Write(s.Path(), data, 0o600)
}

// Validate refuses a document the Agent cannot run as written: a Replica ID that cannot name a container or appears
// twice, an image not named by its digest, a sealed bundle not named by its SHA-256, an unknown priority, state or
// stop signal, a check that is not exactly one of HTTP, TCP and a command, or a volume that grows to no size.
func Validate(document v1.WorkloadsDesired) error {
	if err := validateOwnership(document.Ownership); err != nil {
		return err
	}
	if err := validateCronJobs(document); err != nil {
		return err
	}
	for _, limit := range document.Volumes {
		if !volumeName.MatchString(limit.Volume) || limit.MaxBytes <= 0 {
			return fmt.Errorf("the volume %q cannot grow to %d bytes", limit.Volume, limit.MaxBytes)
		}
	}
	seen := map[string]bool{}
	for _, replica := range document.Replicas {
		if !replicaID.MatchString(replica.ID) {
			return fmt.Errorf("the Replica ID %q cannot name a container", replica.ID)
		}
		if seen[replica.ID] {
			return fmt.Errorf("the Replica %s appears twice", replica.ID)
		}
		seen[replica.ID] = true
		if err := validateReplica(replica); err != nil {
			return fmt.Errorf("the Replica %s: %w", replica.ID, err)
		}
	}
	return nil
}

func validateReplica(replica v1.Replica) error {
	if replica.App == "" || replica.Environment == "" {
		return errors.New("it names no App or Environment")
	}
	if replica.Role != v1.RoleApp && replica.Role != v1.RolePooler && replica.Role != v1.RoleBackup {
		return fmt.Errorf("the role %q is not a Replica's", replica.Role)
	}
	if (replica.Role == v1.RoleBackup) != (replica.WALStream != nil) {
		return errors.New("a WAL stream, and only a WAL stream, is a BACKUP Replica")
	}
	if replica.WALStream != nil && !walPolicy.MatchString(replica.WALStream.Policy) {
		return fmt.Errorf("the WAL stream's policy %q cannot name its spool", replica.WALStream.Policy)
	}
	switch replica.Priority {
	case v1.PriorityProduction, v1.PriorityPreview, v1.PriorityBuild:
	default:
		return fmt.Errorf("the priority %q is unknown", replica.Priority)
	}
	switch replica.State {
	case v1.ReplicaRun, v1.ReplicaDrain, v1.ReplicaStop:
	default:
		return fmt.Errorf("the state %q is unknown", replica.State)
	}
	spec := replica.Spec
	if !byDigest.MatchString(spec.Image) {
		return fmt.Errorf("the image %q is not named by its digest", spec.Image)
	}
	if spec.Sealed != nil && !sealedHash.MatchString(*spec.Sealed) {
		return fmt.Errorf("the sealed bundle %q is not named by its SHA-256", *spec.Sealed)
	}
	if _, err := stopSignal(spec.StopSignal); err != nil {
		return err
	}
	if spec.GracePeriodSeconds < 0 {
		return errors.New("the grace period is negative")
	}
	for name, probe := range map[string]*v1.Probe{"startup": spec.Startup, "readiness": spec.Readiness} {
		if err := validateProbe(probe); err != nil {
			return fmt.Errorf("the %s check: %w", name, err)
		}
	}
	if spec.PreStop != nil && len(*spec.PreStop) == 0 {
		return errors.New("its stop command is empty")
	}
	if err := validateImageMounts(spec.ImageMounts); err != nil {
		return err
	}
	if err := validateCertificate(spec.Certificate); err != nil {
		return err
	}
	return validateVolumes(spec.Volumes)
}

// imageMountName is the directory an image mounts at under its root.
var imageMountName = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,62}$`)

// volumeName is a volume image's name (agent/internal/volumes/image).
var volumeName = regexp.MustCompile(`^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$`)

// validateVolumes refuses a volume name that is no image's, a path that is not absolute and clean, and two volumes on
// one path.
func validateVolumes(volumes []v1.VolumeMount) error {
	paths := map[string]bool{}
	for _, volume := range volumes {
		if !volumeName.MatchString(volume.Volume) {
			return fmt.Errorf("the volume %q cannot name an image", volume.Volume)
		}
		if volume.Snapshot != nil && !volumeName.MatchString(*volume.Snapshot) {
			return fmt.Errorf("the snapshot %q of the volume %s cannot name an image", *volume.Snapshot, volume.Volume)
		}
		if !archivePath(volume.Path) || volume.Path == "/" {
			return fmt.Errorf("the volume %s's path %q is not an absolute, clean path below /", volume.Volume,
				volume.Path)
		}
		if paths[volume.Path] {
			return fmt.Errorf("two volumes are mounted at %s", volume.Path)
		}
		paths[volume.Path] = true
	}
	return nil
}

func validateProbe(probe *v1.Probe) error {
	if probe == nil {
		return nil
	}
	handlers := 0
	if probe.HTTP != nil {
		handlers++
	}
	if probe.TCP != nil {
		handlers++
	}
	if probe.Command != nil {
		handlers++
		if len(*probe.Command) == 0 {
			return errors.New("its command is empty")
		}
	}
	if handlers != 1 {
		return errors.New("it must be exactly one of HTTP, TCP and a command")
	}
	if probe.PeriodSeconds < 1 || probe.TimeoutSeconds < 1 || probe.FailureThreshold < 1 || probe.SuccessThreshold < 1 {
		return errors.New("its period, timeout and thresholds must be at least 1")
	}
	return nil
}

// stopSignal is the signal a name like SIGTERM names, or ImageStopSignal for none: the image's own.
func stopSignal(name *string) (syscall.Signal, error) {
	if name == nil {
		return ImageStopSignal, nil
	}
	signal := unix.SignalNum(*name)
	if signal == 0 {
		return 0, fmt.Errorf("the stop signal %q is unknown", *name)
	}
	return signal, nil
}

// signalName names the signal an exit code over 128 says ended a process, or nil.
func signalName(code int) *string {
	if code <= 128 || code > 128+64 {
		return nil
	}
	name := unix.SignalName(syscall.Signal(code - 128))
	if name == "" {
		return nil
	}
	return &name
}

// specHash is the SHA-256 of a Replica's spec, priority and role, the label that says which spec made its container. The
// images it mounts are left out: an image added is mounted into the running container, and one removed stays until it
// is made again.
func specHash(replica v1.Replica) string {
	spec := replica.Spec
	if spec.ImageMounts != nil {
		spec.ImageMounts = &v1.ImageMounts{Root: spec.ImageMounts.Root}
	}
	// A renewed certificate is written into the running container (renewCertificate), and a spec without one hashes the
	// same, so an Agent update replaces no container.
	hashed := struct {
		v1.RuntimeSpec
		Certificate *v1.ServedCertificate `json:"certificate,omitempty"`
	}{RuntimeSpec: spec}
	if spec.Certificate != nil {
		hashed.Certificate = &v1.ServedCertificate{Path: spec.Certificate.Path, Reload: spec.Certificate.Reload}
	}
	var buffer bytes.Buffer
	encoder := json.NewEncoder(&buffer)
	_ = encoder.Encode(hashed)
	buffer.WriteString(string(replica.Priority))
	// An App's own Replica hashes without its role, so an Agent update replaces none of their containers.
	if replica.Role != v1.RoleApp {
		buffer.WriteString(replica.Role)
	}
	if replica.WALStream != nil {
		buffer.WriteString(replica.WALStream.Policy)
	}
	sum := sha256.Sum256(buffer.Bytes())
	return hex.EncodeToString(sum[:])
}

// validateCronJobs refuses a Cron job named twice, one this Server does not own, a schedule that is not five cron
// fields, and a Run the Agent could not run as a task.
func validateCronJobs(document v1.WorkloadsDesired) error {
	owned := map[string]bool{}
	for _, entry := range document.Ownership {
		owned[entry.Workload] = true
	}
	seen := map[string]bool{}
	for _, job := range document.CronJobs {
		workload := CronWorkload(job.ID)
		if !LeaseWorkload.MatchString(workload) {
			return fmt.Errorf("the Cron job ID %q cannot name a workload", job.ID)
		}
		if seen[job.ID] {
			return fmt.Errorf("the Cron job %s appears twice", job.ID)
		}
		seen[job.ID] = true
		if !owned[workload] {
			return fmt.Errorf("the Cron job %s is not in the document's ownership", job.ID)
		}
		if _, err := ParseSchedule(job.Schedule); err != nil {
			return fmt.Errorf("the Cron job %s: %w", job.ID, err)
		}
		if strings.TrimSpace(job.Command) == "" {
			return fmt.Errorf("the Cron job %s has no command", job.ID)
		}
		if err := ValidateTask(cronTask(job, "cron-check")); err != nil {
			return fmt.Errorf("the Cron job %s: %w", job.ID, err)
		}
	}
	return nil
}

// validateOwnership refuses a fenceable workload named twice, by another name than the control plane writes, or at
// a negative epoch.
func validateOwnership(ownership []v1.OwnershipEpoch) error {
	seen := map[string]bool{}
	for _, owned := range ownership {
		if !LeaseWorkload.MatchString(owned.Workload) || owned.Epoch < 0 {
			return fmt.Errorf("the fenceable workload %q at epoch %d is not one", owned.Workload, owned.Epoch)
		}
		if seen[owned.Workload] {
			return fmt.Errorf("the fenceable workload %s is given twice", owned.Workload)
		}
		seen[owned.Workload] = true
	}
	return nil
}
